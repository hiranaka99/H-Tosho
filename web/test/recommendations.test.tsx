import "./dom.ts";
import { deferred, type Deferred } from "./deferred.ts";
import { mockPageApi } from "./pageApi.ts";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import * as React from "react";
import { act, renderHook, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { isRecord } from "../../server/src/contracts/guards.ts";
import type {
  RecommendationFeedback,
  RecommendationItem,
  RecommendationSet,
  RecommendationSettings,
} from "../src/lib/api/recommendations.ts";
import { Toaster } from "../src/lib/toast.tsx";
import { useRecommendations } from "../src/pages/downloader/useRecommendations.ts";
import { recommendationSet } from "./e2e/fixtures";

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

const set = (
  items: (string | RecommendationItem)[],
  dismissed: string[] = []
): RecommendationSet =>
  recommendationSet({
    mode: "library",
    items: items.map((item) => (typeof item === "string" ? pick(item) : item)),
    dismissedKeys: dismissed.map((id) => `nhentai:${id}`),
  });

const noFeedback: RecommendationFeedback = {
  liked: [],
  mutedArtists: [],
  mutedTags: [],
};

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

/** Each dismissal waits until the test settles it by gallery ID. */
function dismissalsByHand() {
  const requests = new Map<string, Deferred<RecommendationSet>>();
  serve("POST /api/recommendations/dismiss", ({ body }) => {
    assert.ok(
      body &&
        typeof body === "object" &&
        "galleryId" in body &&
        typeof body.galleryId === "string"
    );
    const request = deferred<RecommendationSet>();
    requests.set(body.galleryId, request);
    return request.promise;
  });
  return (galleryId: string) => {
    const request = requests.get(galleryId);
    assert.ok(request, `${galleryId} was dismissed`);
    return request;
  };
}

const library = { id: 7, name: "Manga" };

test("a library toggle shows at once and keeps the saved settings without reading them again", async () => {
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

test("a failed library toggle restores the settings and shows the error", async () => {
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

test("liking a pick saves it and closes the dialog before the server answers", async () => {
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

test("unliking removes the saved preference before the server answers", async () => {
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

test("muting an artist hides their picks at once and the server fills the gaps", async () => {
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

test("muting a tag hides the picks that carry it at once", async () => {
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

test("a failed mute brings back the picks and the feedback and shows the error", async () => {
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

test("unmuting from the feedback manager marks no pick as pending", async () => {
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

test("cards dismissed back to back are each replaced when their response arrives", async () => {
  const dismissal = dismissalsByHand();
  const { hook, ids } = renderRecommendations({ picks: set(["a", "b", "c"]) });

  act(() => void hook.result.current.doDismissGallery(pick("a"), "disliked"));
  act(() => void hook.result.current.doDismissGallery(pick("b"), "disliked"));
  assert.deepEqual(ids(), ["c"]);
  assert.deepEqual(
    hook.result.current.pendingKeys,
    new Set(["nhentai:a", "nhentai:b"])
  );

  // The server answered the first dismissal before it saw the second one.
  await act(async () => dismissal("a").resolve(set(["b", "c", "d"], ["a"])));
  assert.deepEqual(ids(), ["c", "d"], "b stays hidden while it is dismissed");
  assert.deepEqual([...hook.result.current.pendingKeys], ["nhentai:b"]);

  await act(async () =>
    dismissal("b").resolve(set(["c", "d", "e"], ["a", "b"]))
  );
  assert.deepEqual(ids(), ["c", "d", "e"]);
  assert.equal(hook.result.current.pendingKeys.size, 0);
  assert.deepEqual(
    hook.result.current.dismissedGalleries.map((item) => item.galleryId),
    ["a", "b"]
  );
});

test("an earlier dismissal answered last does not undo a later response", async () => {
  const dismissal = dismissalsByHand();
  const { hook, ids } = renderRecommendations({ picks: set(["a", "b", "c"]) });

  act(() => void hook.result.current.doDismissGallery(pick("a"), "disliked"));
  act(() => void hook.result.current.doDismissGallery(pick("b"), "disliked"));
  await act(async () =>
    dismissal("b").resolve(set(["c", "d", "e"], ["a", "b"]))
  );
  await act(async () => dismissal("a").resolve(set(["b", "c", "d"], ["a"])));

  assert.deepEqual(ids(), ["c", "d", "e"]);
  assert.equal(hook.result.current.pendingKeys.size, 0);
});

test("a failed dismissal brings back only its own card", async () => {
  const dismissal = dismissalsByHand();
  const { hook, ids } = renderRecommendations({ picks: set(["a", "b", "c"]) });

  act(() => void hook.result.current.doDismissGallery(pick("a"), "disliked"));
  act(() => void hook.result.current.doDismissGallery(pick("b"), "disliked"));
  await act(async () => dismissal("a").reject(new Error("offline")));

  assert.ok(screen.getByText("Could not dismiss gallery"));
  assert.deepEqual(ids(), ["a", "c"], "a returns to its place; b stays hidden");
  assert.deepEqual(
    hook.result.current.dismissedGalleries.map((item) => item.galleryId),
    ["b"]
  );
  await act(async () => dismissal("b").resolve(set(["a", "c", "d"], ["b"])));
  assert.deepEqual(ids(), ["a", "c", "d"]);
});

async function dismissedA() {
  serve("POST /api/recommendations/dismiss", async () =>
    set(["b", "c", "d"], ["a"])
  );
  const rendered = renderRecommendations({ picks: set(["a", "b", "c"]) });
  await act(() =>
    rendered.hook.result.current.doDismissGallery(pick("a"), "disliked")
  );
  assert.deepEqual(rendered.ids(), ["b", "c", "d"]);
  return rendered;
}

test("undo puts the card back before the server answers", async () => {
  const { hook, ids } = await dismissedA();
  const request = deferred<RecommendationSet>();
  serve("POST /api/recommendations/undo-dismiss", () => request.promise);

  act(() => void hook.result.current.undoDismissGallery(pick("a")));

  assert.deepEqual(ids(), ["a", "b", "c"]);
  assert.equal(hook.result.current.dismissedGalleries.length, 0);
  assert.deepEqual([...hook.result.current.pendingKeys], ["nhentai:a"]);
  await act(async () => request.resolve(set(["a", "b", "d"])));
  assert.deepEqual(
    ids(),
    ["a", "b", "d"],
    "the server decides the final picks"
  );
  assert.equal(hook.result.current.pendingKeys.size, 0);
});

test("a failed undo hides the card again and keeps it undoable", async () => {
  const { hook, ids } = await dismissedA();
  const request = deferred<RecommendationSet>();
  serve("POST /api/recommendations/undo-dismiss", () => request.promise);

  act(() => void hook.result.current.undoDismissGallery(pick("a")));
  await act(async () => request.reject(new Error("offline")));

  assert.deepEqual(ids(), ["b", "c", "d"]);
  assert.deepEqual(
    hook.result.current.dismissedGalleries.map((item) => item.galleryId),
    ["a"]
  );
  assert.equal(hook.result.current.pendingKeys.size, 0);
});

test("an already owned pick names the closest copy H-Tosho found", async () => {
  const reasons: unknown[] = [];
  serve("POST /api/recommendations/dismiss", async ({ body }) => {
    assert.ok(isRecord(body));
    reasons.push(body.reason);
    return { ...set(["b", "c"], ["a"]), closestCopy: "Gallery A (Digital)" };
  });
  const { hook } = renderRecommendations({ picks: set(["a", "b", "c"]) });
  await act(() => hook.result.current.doDismissGallery(pick("a"), "owned"));
  assert.deepEqual(reasons, ["owned"]);
  assert.ok(screen.getByText(/Gallery A \(Digital\)/));
});
