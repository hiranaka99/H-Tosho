import { expect, test, type Page } from "@playwright/test";
import { navigate } from "./navigation";

// At 1280px and wider Task details is a non-modal side panel; below that it is a dialog.
const taskPanel = (page: Page) =>
  page
    .getByRole("dialog")
    .or(page.getByRole("complementary", { name: "Task details" }));
const row = (page: Page, id: number) =>
  page
    .locator("#jobs-panel article")
    .filter({ has: page.locator(`[data-task-open="${id}"]`) });

const search = {
  id: 410,
  type: "find-better-editions",
  payload: { seriesId: 42 },
  status: "completed",
  progressCurrent: 0,
  progressTotal: 0,
  result: {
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
  },
  errorMessage: null,
  createdAt: "2026-12-02T08:00:00Z",
  startedAt: "2026-12-02T08:00:00Z",
  finishedAt: "2026-12-02T08:01:00Z",
  dismissedAt: null,
  context: { series: [{ id: 42, name: "Summer anthology" }] },
};

test.beforeEach(async ({ page }) => {
  await page.route("**/api/recommendations", (route) =>
    route.fulfill({
      json: {
        date: "2026-12-02",
        generatedAt: "2026-12-02T00:00:00Z",
        mode: "popular",
        profile: { artists: [], tags: [], series: [], language: null },
        items: [],
        repeatedCount: 0,
        degradedReason: null,
        ownedKeys: [],
        dismissedKeys: [],
      },
    })
  );
  await page.goto("/");
  await page.getByLabel("Username", { exact: true }).fill("upgrade-test");
  await page
    .getByLabel("Password", { exact: true })
    .fill("upgrade-test-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Home", exact: true })
  ).toBeVisible();
  await page.route("**/api/jobs", (route) => route.fulfill({ json: [search] }));
  await page.route("**/api/jobs/*", (route) =>
    route.fulfill({ json: { job: search, logs: [] } })
  );
});

test("a completed Better Edition Search is named and summarised on the Tasks page", async ({
  page,
}) => {
  await page.goto("/jobs");

  await expect(row(page, 410).getByText("Find better editions")).toBeVisible();
  await expect(row(page, 410).getByText("2 new finds")).toBeVisible();
  // Copies left out and artists cut short are information, not warnings.
  await expect(
    page.getByRole("tab", { name: /^Needs attention/ })
  ).toHaveAttribute("aria-selected", "false");

  await page
    .getByRole("button", {
      name: "View details for task #410: Summer anthology",
      exact: true,
    })
    .click();
  await expect(
    taskPanel(page).getByText(
      "Hitomi.la: 3 artists searched · nHentai: 3 artists searched · 2 new finds · 1 copy not searched for lack of title or artist metadata · nHentai has more than 100 results for Prolific Artist; only the first 100 were read.",
      { exact: true }
    )
  ).toBeVisible();
  // What the Task does names no Doujin Provider: the summary above does.
  await expect(
    taskPanel(page).getByText(
      "Search each Doujin Provider for better editions of the galleries in this series, or in the libraries ticked for the search. Nothing is downloaded.",
      { exact: true }
    )
  ).toBeVisible();
  // The summary counts the new finds; its link opens the tab that lists them.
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
  const troubled = {
    ...search,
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
  await page.route("**/api/jobs", (route) =>
    route.fulfill({ json: [troubled, search] })
  );
  await page.route("**/api/jobs/*", (route) =>
    route.fulfill({
      json: {
        job: route.request().url().endsWith("/411") ? troubled : search,
        logs: [],
      },
    })
  );
  await page.goto("/jobs");

  // The Tasks page opens on what needs a decision: the search with warnings, not the clean one.
  await expect(
    page.getByRole("tab", { name: /^Needs attention/ })
  ).toHaveAttribute("aria-selected", "true");
  await expect(
    row(page, 411).getByText("Completed with warnings")
  ).toBeVisible();
  await expect(row(page, 410)).toHaveCount(0);

  await page
    .getByRole("button", {
      name: "View details for task #411: Winter anthology",
      exact: true,
    })
    .click();
  await expect(
    taskPanel(page).getByText(
      "Hitomi.la: 3 artists searched · nHentai: 1 artist searched · 1 new find · nHentai: 3 queries failed and are left for the next search · nHentai stopped: 3 queries in a row failed; 2 artists left for the next search.",
      { exact: true }
    )
  ).toBeVisible();
});

test("galleries that could not be compared are stated on the Task without asking for attention", async ({
  page,
}) => {
  const counted = {
    ...search,
    result: { ...search.result, galleriesNotCompared: 2 },
  };
  await page.route("**/api/jobs", (route) =>
    route.fulfill({ json: [counted] })
  );
  await page.route("**/api/jobs/*", (route) =>
    route.fulfill({ json: { job: counted, logs: [] } })
  );
  await page.goto("/jobs");

  await expect(row(page, 410).getByText("2 new finds")).toBeVisible();
  await expect(row(page, 410).getByText("Completed with warnings")).toHaveCount(
    0
  );
  await expect(
    page.getByRole("tab", { name: /^Needs attention/ })
  ).toHaveAttribute("aria-selected", "false");
  await page
    .getByRole("button", {
      name: "View details for task #410: Summer anthology",
      exact: true,
    })
    .click();
  await expect(
    taskPanel(page).getByText(
      "2 galleries could not be fully compared, because images could not be fetched or read"
    )
  ).toBeVisible();
});

test("a running Better Edition Search shows its progress per Doujin Provider on the Task, and a cancelled one says what it found", async ({
  page,
}) => {
  const running = {
    ...search,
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
  let task: Record<string, unknown> = running;
  await page.route("**/api/jobs", (route) => route.fulfill({ json: [task] }));
  await page.route("**/api/jobs/*", (route) =>
    route.fulfill({ json: { job: task, logs: [] } })
  );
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
  // Skipped is said in words and has no bar to read as zero progress.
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
  const started = {
    ...search,
    id: 413,
    status: "running",
    result: null,
    finishedAt: null,
    createdAt: "2026-12-03T08:00:00Z",
    startedAt: "2026-12-03T08:00:00Z",
    context: { series: [{ id: 42, name: "Summer anthology" }] },
  };
  let jobs: Record<string, unknown>[] = [search];
  await page.route("**/api/jobs", (route) => route.fulfill({ json: jobs }));
  await page.route("**/api/jobs/*", (route) =>
    route.fulfill({ json: { job: jobs[0], logs: [] } })
  );
  let waiting = 0;
  const countReads: number[] = [];
  await page.route("**/api/doujin/better-editions/count", (route) => {
    countReads.push(Date.now());
    return route.fulfill({ json: { count: waiting } });
  });
  await page.route("**/api/doujin/better-editions/search", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    jobs = [started, search];
    return route.fulfill({ status: 202, json: { id: 413 } });
  });
  // The Libraries shelf comes from Kavita, which the browser tests do not run.
  await page.route("**/api/kavita/status", (route) =>
    route.fulfill({ json: { configured: true, version: "0.9.0" } })
  );
  await page.route("**/api/kavita/libraries", (route) =>
    route.fulfill({
      json: [{ id: 7, name: "E2E Doujinshi", seriesCount: 1 }],
    })
  );
  await page.route("**/api/kavita/libraries/7/series", (route) =>
    route.fulfill({
      json: [
        {
          id: 42,
          name: "Summer anthology",
          libraryId: 7,
          status: "unmatched",
          artists: ["Stand-in Artist"],
          tags: [],
        },
      ],
    })
  );
  await page.route("**/api/libraries/7/override", (route) =>
    route.fulfill({ json: { libraryId: 7, priority: [], autoMatch: false } })
  );

  // Home reads its count of waiting finds.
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

  // The Tasks list already has the search, without waiting for its next poll.
  await navigate(page, "Tasks");
  await expect(row(page, 413).getByText("Find better editions")).toBeVisible({
    timeout: 2_000,
  });

  // Nothing is stored yet: Home shows the count it read, without asking again.
  await navigate(page, "Home");
  await expect(
    page.getByRole("heading", { name: "Home", exact: true })
  ).toBeVisible();
  expect(countReads).toHaveLength(1);

  // The search settles with a find: Home reads its count again.
  waiting = 1;
  jobs = [
    {
      ...started,
      status: "completed",
      finishedAt: "2026-12-03T08:05:00Z",
      result: { ...search.result, newFinds: 1 },
    },
    search,
  ];
  await expect.poll(() => countReads.length, { timeout: 10_000 }).toBe(2);
});
