import { expect, type Page } from "@playwright/test";
import { test } from "./webApp";
import { authenticate } from "./auth";
import { navigate } from "./navigation";
import { sweepTargets } from "./prefetchIntent";
import {
  listedIds,
  openTask,
  row,
  serveJobRoutes,
  taskPanel,
} from "./tasksPage";
import { fulfillPixel, mockKavita, requestsSettled } from "./libraryPage";
import { jobFixture, seriesRow } from "./fixtures";
import type { Job, JobLog } from "../../src/lib/api/jobs";

test.beforeEach(async ({ page }) => {
  await authenticate(page);
});

// ---------------------------------------------------------------------------
// Affected series & undo preview
// ---------------------------------------------------------------------------

/** A library match that affected 1234 series but recorded only a sample of 50. */
const sampledMatchTask = jobFixture({
  id: 520,
  type: "match-unmatched",
  payload: { libraryId: 7 },
  status: "completed",
  progressCurrent: 1234,
  progressTotal: 1234,
  result: { processed: 1234, matched: 1200, suggested: 34, failed: 0 },
  startedAt: "2026-12-02T08:00:00Z",
  finishedAt: "2026-12-02T09:00:00Z",
  context: {
    series: Array.from({ length: 50 }, (_, index) => ({
      id: index + 1,
      name: `Library title ${index + 1}`,
    })),
    seriesCount: 1234,
    libraryId: 7,
    libraryName: "Doujinshi",
  },
});

test("a Task with a sampled series list shows its full count beside the sample", async ({
  page,
}) => {
  await serveJobRoutes(page, () => [sampledMatchTask]);
  await page.goto("/jobs");
  await openTask(page, 520, "Doujinshi · 1234 series").click();
  const panel = taskPanel(page);
  const affected = panel.getByText("Affected series (1234)", { exact: true });
  await expect(affected).toBeVisible();
  await expect(panel.getByText("Preview undo")).toHaveCount(0);
  await affected.click();
  await expect(
    panel.getByText("Showing 50 of 1234 affected series.", { exact: true })
  ).toBeVisible();
  await expect(panel.getByText("Library title 50")).toBeVisible();
});

test("a matching Task says how many series have matches to review", async ({
  page,
}) => {
  await serveJobRoutes(page, () => [sampledMatchTask]);
  await page.goto("/jobs?job=520");
  await expect(
    taskPanel(page).getByText(/34 with matches to review on Home/)
  ).toBeVisible();
  await expect(
    page.getByText("1200 matched · 34 to review on Home")
  ).toBeVisible();
});

test("preview undo checks series on demand and shows protected fields and skipped edits", async ({
  page,
}) => {
  let requests = 0;
  await serveJobRoutes(page, () => [sampledMatchTask]);
  await page.route("**/api/jobs/520", (route) =>
    route.fulfill({
      json: { job: { ...sampledMatchTask, canPreviewUndo: true }, logs: [] },
    })
  );
  await page.route("**/api/jobs/520/undo-preview?*", (route) => {
    requests++;
    const item = {
      seriesId: 51,
      name: "Paper Moon",
      operationId: "one",
      review: "review-one",
      matchAction: "Restore the previous AniList match (42).",
      archiveCount: 0,
      skipReason: null,
      fields: [
        {
          field: "summary",
          before: { present: true, value: "A moon made of paper" },
          protected: false,
          reason: null,
        },
        {
          field: "genres",
          before: { present: true, value: [] },
          protected: true,
          reason: null,
        },
      ],
      keptCovers: 1,
    };
    return route.fulfill({
      json: {
        items: [
          item,
          {
            ...item,
            seriesId: 52,
            operationId: "two",
            review: null,
            name: "Sky",
            skipReason: "Series edited since this Task.",
            fields: [],
          },
        ],
        nextCursor: null,
      },
    });
  });
  await page.goto("/jobs?job=520");
  const panel = taskPanel(page);
  const preview = panel.getByText("Preview undo");
  await expect(preview).toBeVisible();
  expect(requests).toBe(0);
  await preview.click();
  await expect(panel.getByText("A moon made of paper")).toBeVisible();
  await expect(
    panel.getByText("Restore the previous AniList match (42).")
  ).toBeVisible();
  await expect(panel.getByText(/stays unless you unlock/)).toBeVisible();
  await expect(panel.getByText(/Skipped · Series edited/)).toBeVisible();
  await expect(panel.getByText(/cover this Task set stays/)).toBeVisible();
  await page.route("**/api/jobs/520/undo", (route) =>
    route.fulfill({ status: 202, json: { id: 521 } })
  );
  await page.route("**/api/jobs/521", (route) =>
    route.fulfill({
      json: {
        job: {
          ...sampledMatchTask,
          id: 521,
          type: "undo-task",
          payload: { sourceJobId: 520 },
          result: { restored: 1, skipped: 1, failed: 0, items: [] },
        },
        logs: [],
      },
    })
  );
  await panel.getByRole("checkbox", { name: /unlock genres/i }).check();
  const posted = page.waitForRequest("**/api/jobs/520/undo");
  await panel.getByRole("button", { name: "Undo this Task" }).click();
  expect((await posted).postDataJSON()).toEqual({
    reviews: [
      { seriesId: 51, review: "review-one", unlock: ["genres"] },
      { seriesId: 52, review: null, unlock: [] },
    ],
  });
  await expect(page).toHaveURL(/job=521/);
  await expect(
    taskPanel(page).getByText(/1 restored · 1 skipped · 0 failed/)
  ).toBeVisible();
});

// ---------------------------------------------------------------------------
// Better Edition Search tasks
// ---------------------------------------------------------------------------

const searchResult = {
  providers: [
    { source: "hitomi", artistsSearched: 3, limitReached: [] },
    {
      source: "nhentai",
      artistsSearched: 3,
      limitReached: ["Prolific Artist"],
    },
  ],
  newFinds: 2,
  missingMetadata: 1,
};
const betterEditionSearch = jobFixture({
  id: 410,
  type: "find-better-editions",
  payload: { seriesId: 42 },
  result: searchResult,
  startedAt: "2026-12-02T08:00:00Z",
  finishedAt: "2026-12-02T08:01:00Z",
  context: { series: [{ id: 42, name: "Summer anthology" }] },
});

test("a completed Better Edition Search is named and summarised on the Tasks page", async ({
  page,
}) => {
  await serveJobRoutes(page, () => [betterEditionSearch]);
  await page.goto("/jobs");

  await expect(row(page, 410).getByText("Find better editions")).toBeVisible();
  await expect(row(page, 410).getByText("2 new finds")).toBeVisible();
  // Copies left out and artists cut short are information, not warnings.
  await expect(
    page.getByRole("tab", { name: /^Needs attention/ })
  ).toHaveAttribute("aria-selected", "false");

  await openTask(page, 410, "Summer anthology").click();
  await expect(
    taskPanel(page).getByText(
      "Hitomi.la: 3 artists searched · nHentai: 3 artists searched · 2 new finds · 1 copy not searched for lack of title or artist metadata · nHentai has more than 100 results for Prolific Artist; only the first 100 were read.",
      { exact: true }
    )
  ).toBeVisible();
  await expect(
    taskPanel(page).getByText(
      "Search each Doujin Provider for better editions of the galleries in this series, or in the libraries ticked for the search. Nothing is downloaded.",
      { exact: true }
    )
  ).toBeVisible();
  await taskPanel(page)
    .getByRole("link", { name: "Open Better editions", exact: true })
    .click();
  await expect(page).toHaveURL(/\/downloader\?tab=better-editions$/);
  await expect(
    page.getByRole("tab", { name: "Better editions", exact: true })
  ).toHaveAttribute("aria-selected", "true");
});

test("a Better Edition Search with failed queries and a stopped Doujin Provider needs attention; a clean one does not", async ({
  page,
}) => {
  const troubled: Job = {
    ...betterEditionSearch,
    id: 411,
    payload: { seriesId: 43 },
    result: {
      providers: [
        { source: "hitomi", artistsSearched: 3, limitReached: [] },
        {
          source: "nhentai",
          artistsSearched: 1,
          limitReached: [],
          failed: 3,
          stopped: { reason: "3 queries in a row failed", artistsLeft: 2 },
        },
      ],
      newFinds: 1,
      missingMetadata: 0,
    },
    context: { series: [{ id: 43, name: "Winter anthology" }] },
  };
  await serveJobRoutes(page, () => [troubled, betterEditionSearch]);
  await page.goto("/jobs");

  await expect(
    page.getByRole("tab", { name: /^Needs attention/ })
  ).toHaveAttribute("aria-selected", "true");
  await expect(
    row(page, 411).getByText("Completed with warnings")
  ).toBeVisible();
  await expect(row(page, 410)).toHaveCount(0);

  await openTask(page, 411, "Winter anthology").click();
  await expect(
    taskPanel(page).getByText(
      "Hitomi.la: 3 artists searched · nHentai: 1 artist searched · 1 new find · nHentai: 3 queries failed and are left for the next search · nHentai stopped: 3 queries in a row failed; 2 artists left for the next search.",
      { exact: true }
    )
  ).toBeVisible();
});

test("a running Better Edition Search shows its progress per Doujin Provider on the Task, and a cancelled one says what it found", async ({
  page,
}) => {
  const running: Job = {
    ...betterEditionSearch,
    id: 412,
    status: "running",
    result: null,
    finishedAt: null,
    progressCurrent: 3,
    progressTotal: 12,
    progressDetail: {
      lanes: [
        {
          source: "hitomi",
          state: "searching",
          artistsDone: 3,
          artistsTotal: 12,
        },
        {
          source: "nhentai",
          state: "skipped",
          artistsDone: 0,
          artistsTotal: 0,
          reason: "every artist was searched in the last 30 days",
        },
      ],
      newFinds: 2,
    },
  };
  let task: Job = running;
  await serveJobRoutes(page, () => [task]);
  await page.goto("/jobs?job=412");

  const lanes = taskPanel(page)
    .getByRole("list", { name: "Progress per Doujin Provider" })
    .getByRole("listitem");
  await expect(lanes).toHaveCount(2);
  await expect(lanes.nth(0)).toContainText("Hitomi.la");
  await expect(lanes.nth(0)).toContainText("3 of 12 artists");
  await expect(lanes.nth(0).getByRole("progressbar")).toHaveAttribute(
    "aria-valuenow",
    "3"
  );
  await expect(lanes.nth(1)).toContainText(
    "Skipped: every artist was searched in the last 30 days"
  );
  await expect(lanes.nth(1).getByRole("progressbar")).toHaveCount(0);

  task = {
    ...running,
    status: "cancelled",
    finishedAt: "2026-12-02T08:05:00Z",
  };
  await page.reload();

  await expect(
    taskPanel(page).getByText(
      "Cancelled. 2 new finds were stored before it stopped and are kept.",
      { exact: true }
    )
  ).toBeVisible();
});

test("a Better Edition Search started from Libraries is listed on Tasks at once, and Home's count of waiting finds is read again only when it settles", async ({
  page,
}) => {
  const started: Job = {
    ...betterEditionSearch,
    id: 413,
    status: "running",
    result: null,
    finishedAt: null,
    createdAt: "2026-12-03T08:00:00Z",
    startedAt: "2026-12-03T08:00:00Z",
    context: { series: [{ id: 42, name: "Summer anthology" }] },
  };
  let jobs: Job[] = [betterEditionSearch];
  await serveJobRoutes(page, () => jobs);
  let waiting = 0;
  const countReads: number[] = [];
  await page.route("**/api/doujin/better-editions/count", (route) => {
    countReads.push(Date.now());
    return route.fulfill({ json: { count: waiting } });
  });
  await page.route("**/api/doujin/better-editions/search", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    jobs = [started, betterEditionSearch];
    return route.fulfill({ status: 202, json: { id: 413 } });
  });
  await mockKavita(page, [
    seriesRow({
      id: 42,
      name: "Summer anthology",
      artists: ["Stand-in Artist"],
    }),
  ]);
  await page.route("**/api/libraries/7/override", (route) =>
    route.fulfill({ json: { libraryId: 7, autoMatch: false } })
  );

  await page.goto("/");
  await expect.poll(() => countReads.length).toBe(1);
  await navigate(page, "Libraries");
  await page
    .getByRole("button", { name: "Actions for Summer anthology" })
    .click();
  await page.getByRole("menuitem", { name: "Find better editions" }).click();
  await expect(
    page.getByRole("status").filter({ hasText: "Better Edition Search queued" })
  ).toBeVisible();

  await navigate(page, "Tasks");
  await expect(row(page, 413).getByText("Find better editions")).toBeVisible({
    timeout: 2_000,
  });

  await navigate(page, "Home");
  await expect(
    page.getByRole("heading", { name: "Home", exact: true })
  ).toBeVisible();
  expect(countReads).toHaveLength(1);

  waiting = 1;
  jobs = [
    {
      ...started,
      status: "completed",
      finishedAt: "2026-12-03T08:05:00Z",
      result: { ...searchResult, newFinds: 1 },
    },
    betterEditionSearch,
  ];
  await expect.poll(() => countReads.length, { timeout: 10_000 }).toBe(2);
});

// ---------------------------------------------------------------------------
// Prefetching and incremental log tailing
// ---------------------------------------------------------------------------

const scanTask = (id: number, libraryName: string, status: Job["status"]) =>
  jobFixture({
    id,
    type: "scan-new",
    status,
    progressCurrent: 1,
    progressTotal: 4,
    startedAt: "2026-12-06T08:00:00Z",
    finishedAt: status === "running" ? null : "2026-12-06T08:05:00Z",
    context: { series: [], libraryId: id, libraryName },
  });
const logLine = (id: number, jobId: number, message: string): JobLog => ({
  id,
  jobId,
  level: "info",
  message,
  createdAt: "2026-12-06T08:01:00Z",
});

test("hovering or focusing a Task row loads its details before it is opened", async ({
  page,
}) => {
  const entries = [
    { job: scanTask(503, "Books", "completed"), logs: [] as JobLog[] },
    {
      job: scanTask(502, "Magazines", "completed"),
      logs: [logLine(20, 502, "Scanned Magazines")],
    },
    {
      job: scanTask(501, "Doujinshi", "completed"),
      logs: [logLine(10, 501, "Scanned Doujinshi")],
    },
  ];
  const requests = await serveJobRoutes(
    page,
    () => entries.map((entry) => entry.job),
    (id) => entries.find((entry) => entry.job.id === id)?.logs ?? []
  );
  await page.goto("/jobs?filter=all");
  await expect(openTask(page, 502, "Magazines")).toBeVisible();
  await sweepTargets(page.locator("[data-task-open]"));
  expect(requests).toEqual([]);

  await row(page, 502).hover();
  await expect.poll(() => requests).toEqual(["502"]);
  await openTask(page, 501, "Doujinshi").focus();
  await expect.poll(() => requests).toEqual(["502", "501"]);

  // A press alone is sufficient, without a preceding hover or a click.
  await openTask(page, 503, "Books").dispatchEvent("pointerdown", {
    button: 0,
  });
  await expect.poll(() => requests).toEqual(["502", "501", "503"]);

  // Opening a warmed Task reads the prefetched details without asking again.
  await openTask(page, 502, "Magazines").click();
  const panel = taskPanel(page);
  await expect(panel.getByText("Logs (1)")).toBeVisible();
  await requestsSettled(page);
  expect(requests).toEqual(["502", "501", "503"]);
});

test("watching an active Task appends only new log lines, and keeps them once it Settles", async ({
  page,
}) => {
  const watched = {
    job: scanTask(601, "Doujinshi", "running"),
    logs: [
      logLine(1, 601, "Scan started"),
      logLine(2, 601, "Reading folder 1"),
    ],
  };
  const requests = await serveJobRoutes(
    page,
    () => [watched.job],
    () => watched.logs
  );
  await page.goto("/jobs?filter=all&job=601");
  const panel = taskPanel(page);
  await expect(panel.getByText("Reading folder 1")).toBeVisible();

  watched.logs.push(
    logLine(3, 601, "Reading folder 2"),
    logLine(4, 601, "Reading folder 3")
  );
  await expect(panel.getByText("Reading folder 3")).toBeVisible();
  await expect(panel.getByText("Reading folder 1")).toHaveCount(1);
  await expect(panel.getByText("Reading folder 2")).toHaveCount(1);

  expect(requests[0]).toBe("601");
  expect(requests).toContain("601>2");
  for (const request of requests.slice(1)) expect(request).toMatch(/^601>\d+$/);

  watched.logs.push(logLine(5, 601, "Scan finished"));
  watched.job = scanTask(601, "Doujinshi", "completed");
  await expect(panel.getByText("Logs (5)")).toBeVisible();
  expect(requests).toContain("601>4");
});

// ---------------------------------------------------------------------------
// Steady row order while pointer hovers
// ---------------------------------------------------------------------------

const coverSrc = (page: Page, id: number) =>
  row(page, id).locator("img").getAttribute("src");

test("rows hold their order under the pointer while a Task runs and catch up when it leaves", async ({
  page,
}) => {
  const evening = { id: 12, name: "Evening collection" };
  const anthology = { id: 11, name: "Summer anthology" };
  const jobs: Job[] = [
    jobFixture({
      id: 405,
      type: "scan-downloaded",
      createdAt: "2026-11-28T08:10:00Z",
      startedAt: "2026-11-28T08:10:00Z",
      finishedAt: "2026-11-28T08:11:00Z",
      context: { series: [evening] },
    }),
    jobFixture({
      id: 404,
      type: "edit-comicinfo",
      createdAt: "2026-11-28T08:05:00Z",
      startedAt: "2026-11-28T08:05:00Z",
      finishedAt: "2026-11-28T08:06:00Z",
      context: { series: [anthology] },
    }),
    jobFixture({
      id: 401,
      type: "sync-series",
      status: "running",
      payload: { seriesIds: [evening.id] },
      progressCurrent: 1,
      progressTotal: 4,
      createdAt: "2026-11-28T08:00:00Z",
      startedAt: "2026-11-28T08:00:00Z",
      context: { series: [evening] },
    }),
  ];
  await serveJobRoutes(page, () => jobs);
  await page.route("**/api/kavita/series/*/cover*", fulfillPixel);
  await page.goto("/jobs?filter=all");
  await expect.poll(() => listedIds(page)).toEqual([401, 405, 404]);

  await row(page, 405).hover();
  const runningCover = await coverSrc(page, 401);
  const sync = jobs.find((job) => job.id === 401)!;
  sync.status = "completed";
  sync.progressCurrent = 4;
  sync.finishedAt = "2026-11-28T08:20:00Z";
  sync.result = { processed: 1, matched: 1, failed: 0, coverUpdated: true };

  // The next poll lands: the finished sync shows a fresh cover…
  await expect
    .poll(() => coverSrc(page, 401), { timeout: 10_000 })
    .not.toBe(runningCover);
  // …while the row stays where the pointer found it.
  expect(await listedIds(page)).toEqual([401, 405, 404]);

  await page.mouse.move(0, 0);
  await expect.poll(() => listedIds(page)).toEqual([405, 404, 401]);
});
