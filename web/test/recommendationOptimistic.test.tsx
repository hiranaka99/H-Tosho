// oxlint-disable-next-line import/no-unassigned-import -- registers the DOM before React loads
import "./dom.ts";
import { mockPageApi } from "./pageApi.ts";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import * as React from "react";
import { act, renderHook, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  RecommendationFeedback,
  RecommendationItem,
  RecommendationSet,
  RecommendationSettings,
} from "../src/lib/api/recommendations.ts";
import { Toaster } from "../src/lib/toast.tsx";
import { useRecommendations } from "../src/pages/downloader/useRecommendations.ts";

const { serve } = mockPageApi();
const clients: QueryClient[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.clear();
});

const pick = (
  id: string,
  { artists = [], tags = [] }: { artists?: string[]; tags?: string[] } = {}
): RecommendationItem => ({
  source: "nhentai",
  galleryId: id,
  title: `Gallery ${id}`,
  tags,
  artists,
  reasons: [],
});

const set = (items: RecommendationItem[]): RecommendationSet => ({
  date: "2026-12-06",
  generatedAt: "2026-12-06T08:00:00Z",
  mode: "library",
  profile: { artists: [], tags: [], series: [], language: null },
  items,
  repeatedCount: 0,
  degradedReason: null,
  ownedKeys: [],
  dismissedKeys: [],
});

const noFeedback: RecommendationFeedback = {
  liked: [],
  mutedArtists: [],
  mutedTags: [],
};

/** A request the test settles by hand. */
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function renderRecommendations({
  picks = set([]),
  settings = { excludedLibraryIds: [] },
  feedback = noFeedback,
}: {
  picks?: RecommendationSet;
  settings?: RecommendationSettings;
  feedback?: RecommendationFeedback;
} = {}) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  clients.push(qc);
  qc.setQueryData(["recommendations"], picks);
  qc.setQueryData(["recommendation-settings"], settings);
  qc.setQueryData(["recommendation-feedback"], feedback);
  const settingsReads = serve("GET /api/recommendations/settings", async () =>
    qc.getQueryData(["recommendation-settings"])
  );
  serve("GET /api/recommendations/feedback", async () =>
    qc.getQueryData(["recommendation-feedback"])
  );
  serve("GET /api/recommendations/libraries", async () => []);
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={qc}>
      {children}
      <Toaster />
    </QueryClientProvider>
  );
  const hook = renderHook(() => useRecommendations("recommend"), { wrapper });
  const ids = () =>
    hook.result.current.visibleRecs.map((item) => item.galleryId);
  return { qc, hook, ids, settingsReads };
}

const library = { id: 7, name: "Manga" };

void test("a library toggle shows at once and keeps the saved settings without reading them again", async () => {
  const save = deferred<RecommendationSettings>();
  serve("POST /api/recommendations/settings", () => save.promise);
  const { hook, settingsReads } = renderRecommendations();
  const readsBefore = settingsReads.mock.callCount();

  act(() => void hook.result.current.toggleRecLibrary(library));

  assert.deepEqual(hook.result.current.recSettings?.excludedLibraryIds, [7]);
  assert.deepEqual([...hook.result.current.recLibraryPendingIds], [7]);
  await act(async () => save.resolve({ excludedLibraryIds: [7, 9] }));
  assert.deepEqual(
    hook.result.current.recSettings?.excludedLibraryIds,
    [7, 9],
    "the server's saved settings go straight into the cache"
  );
  assert.equal(hook.result.current.recLibraryPendingIds.size, 0);
  assert.equal(settingsReads.mock.callCount(), readsBefore);
});

void test("a failed library toggle restores the settings and shows the error", async () => {
  const save = deferred<RecommendationSettings>();
  serve("POST /api/recommendations/settings", () => save.promise);
  const { hook } = renderRecommendations({
    settings: { excludedLibraryIds: [3] },
  });

  act(() => void hook.result.current.toggleRecLibrary(library));
  assert.deepEqual(hook.result.current.recSettings?.excludedLibraryIds, [3, 7]);
  await act(async () => save.reject(new Error("Kavita is offline")));

  assert.deepEqual(hook.result.current.recSettings?.excludedLibraryIds, [3]);
  assert.equal(hook.result.current.recLibraryPendingIds.size, 0);
  assert.ok(screen.getByText("Could not update libraries"));
  assert.ok(screen.getByText("Kavita is offline"));
});

type FeedbackReply = {
  feedback: RecommendationFeedback;
  recommendations: RecommendationSet;
};

void test("liking a pick saves it and closes the dialog before the server answers", async () => {
  const reply = deferred<FeedbackReply>();
  serve("POST /api/recommendations/feedback", () => reply.promise);
  const a = pick("a"),
    b = pick("b");
  const { hook } = renderRecommendations({ picks: set([a, b]) });
  await act(async () => undefined);
  act(() => hook.result.current.setFeedbackItem(a));

  act(
    () =>
      void hook.result.current.updateFeedback({
        action: "like",
        source: "nhentai",
        galleryId: "a",
      })
  );

  assert.equal(hook.result.current.feedbackItem, null);
  assert.deepEqual(
    hook.result.current.feedbackQuery.data?.liked.map((g) => g.galleryId),
    ["a"]
  );
  assert.deepEqual([...hook.result.current.pendingKeys], ["nhentai:a"]);
  await act(async () =>
    reply.resolve({
      feedback: { ...noFeedback, liked: [a] },
      recommendations: set([a, b]),
    })
  );
  assert.deepEqual(
    hook.result.current.feedbackQuery.data?.liked.map((g) => g.galleryId),
    ["a"]
  );
  assert.equal(hook.result.current.pendingKeys.size, 0);
});

void test("unliking removes the saved preference before the server answers", async () => {
  const reply = deferred<FeedbackReply>();
  serve("POST /api/recommendations/feedback", () => reply.promise);
  const a = pick("a");
  const { hook } = renderRecommendations({
    picks: set([a]),
    feedback: { ...noFeedback, liked: [a] },
  });

  act(
    () =>
      void hook.result.current.updateFeedback({
        action: "unlike",
        source: "nhentai",
        galleryId: "a",
      })
  );

  assert.deepEqual(hook.result.current.feedbackQuery.data?.liked, []);
  await act(async () =>
    reply.resolve({ feedback: noFeedback, recommendations: set([a]) })
  );
  assert.deepEqual(hook.result.current.feedbackQuery.data?.liked, []);
});

void test("muting an artist hides their picks at once and the server fills the gaps", async () => {
  const reply = deferred<FeedbackReply>();
  serve("POST /api/recommendations/feedback", () => reply.promise);
  const a = pick("a", { artists: ["Mizu_Iro"] }),
    b = pick("b", { artists: ["mizu iro", "Other"] }),
    c = pick("c", { artists: ["Other"] });
  const { hook, ids } = renderRecommendations({ picks: set([a, b, c]) });
  act(() => hook.result.current.setFeedbackItem(a));

  act(
    () =>
      void hook.result.current.updateFeedback({
        action: "mute-artist",
        source: "nhentai",
        galleryId: "a",
        artist: "Mizu_Iro",
      })
  );

  assert.equal(hook.result.current.feedbackItem, null);
  assert.deepEqual(ids(), ["c"]);
  assert.deepEqual(hook.result.current.feedbackQuery.data?.mutedArtists, [
    "mizu iro",
  ]);
  await act(async () =>
    reply.resolve({
      feedback: { ...noFeedback, mutedArtists: ["mizu iro"] },
      recommendations: set([c, pick("d"), pick("e")]),
    })
  );
  assert.deepEqual(ids(), ["c", "d", "e"]);
});

void test("muting a tag hides the picks that carry it at once", async () => {
  const reply = deferred<FeedbackReply>();
  serve("POST /api/recommendations/feedback", () => reply.promise);
  const a = pick("a", { tags: ["female:big_breasts"] }),
    b = pick("b", { tags: ["big breasts"] }),
    c = pick("c", { tags: ["glasses"] });
  const { hook, ids } = renderRecommendations({ picks: set([a, b, c]) });

  act(
    () =>
      void hook.result.current.updateFeedback({
        action: "mute-tag",
        source: "nhentai",
        galleryId: "a",
        tag: "female:big_breasts",
      })
  );

  assert.deepEqual(ids(), ["c"]);
  assert.deepEqual(hook.result.current.feedbackQuery.data?.mutedTags, [
    "big breasts",
  ]);
  await act(async () =>
    reply.resolve({
      feedback: { ...noFeedback, mutedTags: ["big breasts"] },
      recommendations: set([c]),
    })
  );
});

void test("a failed mute brings back the picks and the feedback and shows the error", async () => {
  const reply = deferred<FeedbackReply>();
  serve("POST /api/recommendations/feedback", () => reply.promise);
  const a = pick("a", { artists: ["Mizu"] }),
    c = pick("c");
  const { hook, ids } = renderRecommendations({
    picks: set([a, c]),
    feedback: { ...noFeedback, mutedArtists: ["someone"] },
  });

  act(
    () =>
      void hook.result.current.updateFeedback({
        action: "mute-artist",
        source: "nhentai",
        galleryId: "a",
        artist: "Mizu",
      })
  );
  assert.deepEqual(ids(), ["c"]);
  await act(async () => reply.reject(new Error("Database is locked")));

  assert.deepEqual(ids(), ["a", "c"]);
  assert.deepEqual(hook.result.current.feedbackQuery.data?.mutedArtists, [
    "someone",
  ]);
  assert.equal(hook.result.current.pendingKeys.size, 0);
  assert.ok(screen.getByText("Could not save recommendation feedback"));
  assert.ok(screen.getByText("Database is locked"));
});

void test("unmuting from the feedback manager marks no pick as pending", async () => {
  const reply = deferred<FeedbackReply>();
  serve("POST /api/recommendations/feedback", () => reply.promise);
  const { hook } = renderRecommendations({
    picks: set([pick("a"), pick("b")]),
    feedback: { ...noFeedback, mutedArtists: ["mizu"] },
  });

  act(
    () =>
      void hook.result.current.updateFeedback({
        action: "unmute-artist",
        source: "hitomi",
        galleryId: "artist",
        artist: "mizu",
      })
  );

  assert.deepEqual(hook.result.current.feedbackQuery.data?.mutedArtists, []);
  for (const id of ["a", "b"])
    assert.ok(!hook.result.current.pendingKeys.has(`nhentai:${id}`));
  await act(async () =>
    reply.resolve({ feedback: noFeedback, recommendations: set([pick("a")]) })
  );
});
