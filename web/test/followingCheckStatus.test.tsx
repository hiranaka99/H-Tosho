import "./dom.ts";
import { mockPageApi } from "./pageApi.ts";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import {
  QueryClient,
  QueryClientProvider,
  QueryObserver,
} from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { act, render, screen, waitFor } from "@testing-library/react";
import { jobFixture, watchedSearch } from "./e2e/fixtures.ts";
import { FollowingCheckStatus } from "../src/pages/downloader/FollowingCheckStatus.tsx";
import { jobs as fetchJobs, type Job } from "../src/lib/api/jobs.ts";
import { queryKeys } from "../src/lib/queryKeys.ts";
import { createSettleTracker } from "../src/lib/settleTracker.ts";

const watch = watchedSearch({
  id: 1,
  query: "artist:example",
  nextCheckAt: "2026-12-06T12:15:00Z",
  lastCheckedAt: "2026-12-06T09:00:00Z",
  lastNewCount: 0,
});

const check = (
  id: number,
  status: Job["status"],
  progressCurrent = 0,
  result: Job["result"] = null
) =>
  jobFixture({
    id,
    type: "check-watched-searches",
    status,
    progressCurrent,
    progressTotal: 52,
    result,
    createdAt: "2026-12-06T10:00:00.000Z",
    finishedAt: status === "completed" ? "2026-12-06T10:01:00.000Z" : null,
  });

const { serve, requests: apiRequests } = mockPageApi();
const stops: (() => void)[] = [];
afterEach(() => {
  stops.splice(0).forEach((stop) => stop());
});

/**
 * Following's check status line inside an app whose Settle tracker polls the
 * Task list, with the feed and watch list on screen. Every request the page
 * makes is recorded.
 */
async function following(initial: Job[]) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  let jobs = initial;
  serve("GET /api/jobs", () => jobs);
  serve("POST /api/watched-searches/check", () => {
    jobs = [check(9001, "queued")];
    return { id: 9001 };
  });
  const tracker = createSettleTracker(qc, fetchJobs);
  stops.push(tracker.start(), () => qc.clear());
  // The feed (which carries the Inbox and History counts) and the watch list.
  const refetches = { feed: 0, watches: 0 };
  const lists = [
    new QueryObserver(qc, {
      queryKey: queryKeys.watchedGalleryFeed("inbox", "", "", "", 1),
      queryFn: () => {
        refetches.feed++;
        return { items: [] };
      },
    }),
    new QueryObserver(qc, {
      queryKey: queryKeys.watchedSearches(),
      queryFn: () => {
        refetches.watches++;
        return [watch];
      },
    }),
  ];
  for (const observer of lists) stops.push(observer.subscribe(() => undefined));
  await waitFor(() => assert.deepEqual(refetches, { feed: 1, watches: 1 }));
  refetches.feed = 0;
  refetches.watches = 0;
  await qc.refetchQueries({ queryKey: queryKeys.jobs() });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <FollowingCheckStatus watches={[watch]} />
      </MemoryRouter>
    </QueryClientProvider>
  );
  return {
    qc,
    requests: apiRequests,
    refetches,
    /** The server's Task list changes and the Settle tracker's poll reads it. */
    poll: async (next: Job[]) => {
      jobs = next;
      await act(() => qc.refetchQueries({ queryKey: queryKeys.jobs() }));
    },
    /** Queries that refetch on a timer of their own. */
    timers: () =>
      qc
        .getQueryCache()
        .getAll()
        .flatMap((query) => query.observers)
        .filter((observer) => observer.options.refetchInterval),
  };
}

const statusRequests = (requests: readonly string[]) =>
  requests.filter((url) => url.includes("check-status"));

test("check progress follows the Task poll with no polling of its own", async () => {
  const { poll, requests, timers } = await following([
    check(9000, "running", 3),
  ]);
  await screen.findByText("Checking 3 of 52 watches…");
  await poll([check(9000, "running", 4)]);
  await screen.findByText("Checking 4 of 52 watches…");
  // Only the Settle tracker's Task poll runs on a timer.
  assert.equal(timers().length, 1);
  assert.deepEqual(statusRequests(requests), []);
});

test("a settled check refetches the feed and the watch list once each", async () => {
  const { poll, refetches } = await following([check(9000, "running", 51)]);
  await screen.findByText("Checking 51 of 52 watches…");
  await poll([check(9000, "completed", 52, { newGalleries: 3 })]);
  await screen.findByText(/· 3 new/);
  // Let any late refresh land before counting.
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  assert.deepEqual(refetches, { feed: 1, watches: 1 });
});

test("with no check running, Following makes no check-status requests", async () => {
  const { requests } = await following([
    check(8999, "completed", 52, { newGalleries: 3 }),
  ]);
  await screen.findByText(/· 3 new/);
  const link = screen.getByRole("link", { name: "View check" });
  assert.equal(link.getAttribute("href"), "/jobs?job=8999");
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  assert.deepEqual(statusRequests(requests), []);
});

test("Check now shows the queued check from the Task list", async () => {
  const { poll } = await following([]);
  await screen.findByText(/Checked/);
  await act(async () => {
    screen.getByRole("button", { name: /Check now/ }).click();
  });
  await screen.findByText("Check queued…");
  await poll([check(9001, "running", 1)]);
  await screen.findByText("Checking 1 of 52 watches…");
});
