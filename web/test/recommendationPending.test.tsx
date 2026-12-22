// oxlint-disable-next-line import/no-unassigned-import -- registers the DOM before React loads
import "./dom.ts";
import { mockPageApi } from "./pageApi.ts";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import * as React from "react";
import { act, render, renderHook, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { isRecord } from "../../server/src/contracts/guards.ts";
import type {
  RecommendationItem,
  RecommendationSet,
} from "../src/lib/api/recommendations.ts";
import { Toaster } from "../src/lib/toast.tsx";
import { useRecommendations } from "../src/pages/downloader/useRecommendations.ts";

const { serve } = mockPageApi();
const clients: QueryClient[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.clear();
});

const pick = (id: string): RecommendationItem => ({
  source: "nhentai",
  galleryId: id,
  title: `Gallery ${id}`,
  tags: [],
  artists: [],
  reasons: [],
});

const set = (ids: string[], dismissed: string[] = []): RecommendationSet => ({
  date: "2026-12-06",
  generatedAt: "2026-12-06T08:00:00Z",
  mode: "library",
  profile: { artists: [], tags: [], series: [], language: null },
  items: ids.map(pick),
  repeatedCount: 0,
  degradedReason: null,
  ownedKeys: [],
  dismissedKeys: dismissed.map((id) => `nhentai:${id}`),
});

/** A request the test settles by hand, in any order. */
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Each dismissal waits until the test settles it by gallery ID. */
function dismissalsByHand() {
  const requests = new Map<
    string,
    ReturnType<typeof deferred<RecommendationSet>>
  >();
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

function renderRecommendations(initial: RecommendationSet) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(qc);
  qc.setQueryData(["recommendations"], initial);
  serve("GET /api/recommendations/feedback", async () => ({
    liked: [],
    mutedArtists: [],
    mutedTags: [],
  }));
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  const hook = renderHook(() => useRecommendations("search"), { wrapper });
  const ids = () =>
    hook.result.current.visibleRecs.map((item) => item.galleryId);
  return { qc, hook, ids };
}

void test("dismissing a card marks only that card as pending", async () => {
  const request = deferred<RecommendationSet>();
  serve("POST /api/recommendations/dismiss", () => request.promise);
  const { hook } = renderRecommendations(set(["a", "b", "c"]));

  act(() => void hook.result.current.doDismissGallery(pick("a"), "disliked"));

  assert.deepEqual([...hook.result.current.pendingKeys], ["nhentai:a"]);
  await act(async () => request.resolve(set(["b", "c", "d"], ["a"])));
  assert.equal(hook.result.current.pendingKeys.size, 0);
});

void test("cards dismissed back to back are each replaced when their response arrives", async () => {
  const dismissal = dismissalsByHand();
  const { hook, ids } = renderRecommendations(set(["a", "b", "c"]));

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

void test("an earlier dismissal answered last does not undo a later response", async () => {
  const dismissal = dismissalsByHand();
  const { hook, ids } = renderRecommendations(set(["a", "b", "c"]));

  act(() => void hook.result.current.doDismissGallery(pick("a"), "disliked"));
  act(() => void hook.result.current.doDismissGallery(pick("b"), "disliked"));
  await act(async () =>
    dismissal("b").resolve(set(["c", "d", "e"], ["a", "b"]))
  );
  await act(async () => dismissal("a").resolve(set(["b", "c", "d"], ["a"])));

  assert.deepEqual(ids(), ["c", "d", "e"]);
  assert.equal(hook.result.current.pendingKeys.size, 0);
});

void test("a failed dismissal brings back only its own card", async () => {
  const dismissal = dismissalsByHand();
  const { hook, ids } = renderRecommendations(set(["a", "b", "c"]));

  act(() => void hook.result.current.doDismissGallery(pick("a"), "disliked"));
  act(() => void hook.result.current.doDismissGallery(pick("b"), "disliked"));
  await act(async () => dismissal("a").reject(new Error("offline")));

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
  const rendered = renderRecommendations(set(["a", "b", "c"]));
  await act(() =>
    rendered.hook.result.current.doDismissGallery(pick("a"), "disliked")
  );
  assert.deepEqual(rendered.ids(), ["b", "c", "d"]);
  return rendered;
}

void test("undo puts the card back before the server answers", async () => {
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

void test("a failed undo hides the card again and keeps it undoable", async () => {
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

void test("an already owned pick names the closest copy H-Tosho found", async () => {
  const reasons: unknown[] = [];
  serve("POST /api/recommendations/dismiss", async ({ body }) => {
    assert.ok(isRecord(body));
    reasons.push(body.reason);
    return { ...set(["b", "c"], ["a"]), closestCopy: "Gallery A (Digital)" };
  });
  const { hook } = renderRecommendations(set(["a", "b", "c"]));
  render(<Toaster />);
  await act(() => hook.result.current.doDismissGallery(pick("a"), "owned"));
  assert.deepEqual(reasons, ["owned"]);
  assert.ok(screen.getByText(/Gallery A \(Digital\)/));
});
