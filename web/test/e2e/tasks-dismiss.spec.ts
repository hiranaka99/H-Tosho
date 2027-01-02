import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "./webApp";
import { authenticate } from "./auth";
import {
  taskPanel,
  row,
  openTask,
  sidebarAttention,
  listedIds,
  serveJobRoutes,
} from "./tasksPage";
import { jobFixture } from "./fixtures";
import { requestsSettled } from "./libraryPage";
import { renderStamp } from "./renderStamp";
import type { Job } from "../../src/lib/api/jobs";

const anthology = "Summer anthology";
const base = {
  progressCurrent: 1,
  progressTotal: 1,
  createdAt: "2026-11-28T08:00:00Z",
  startedAt: "2026-11-28T08:00:00Z",
  finishedAt: "2026-11-28T08:05:00Z",
};
const fixture = (): Job[] => [
  jobFixture({
    ...base,
    id: 305,
    type: "scan-new",
    result: { processed: 4, failed: 0 },
    context: { series: [], libraryId: 7, libraryName: "Doujinshi" },
  }),
  jobFixture({
    ...base,
    id: 303,
    type: "scan-new",
    status: "failed",
    errorMessage: "Kavita did not answer the library scan",
    context: { series: [], libraryId: 8, libraryName: "Magazines" },
  }),
  jobFixture({
    ...base,
    id: 302,
    type: "match-series",
    payload: { seriesId: 12 },
    status: "failed",
    errorMessage: "Provider search timed out",
    context: { series: [{ id: 12, name: "Evening collection" }] },
  }),
  jobFixture({
    ...base,
    id: 301,
    type: "apply-series",
    payload: { seriesId: 11, providerId: "anilist", providerSeriesId: "1" },
    result: {
      processed: 1,
      matched: 1,
      failed: 0,
      warnings: ["Chapter 3 archive could not be opened"],
    },
    context: { series: [{ id: 11, name: anthology }] },
  }),
];

test.beforeEach(async ({ page }) => {
  await authenticate(page);
});

/** A stateful stand-in for the jobs API: dismissals persist across reloads. */
async function serveTasks(page: Page) {
  const jobs = fixture();
  const dismissed: number[] = [];
  await serveJobRoutes(
    page,
    () => jobs,
    (id) => {
      const job = jobs.find((entry) => entry.id === id);
      if (!job) return [];
      return [
        {
          id: id * 10,
          jobId: id,
          level: "info",
          message: `Starting task #${id}`,
          createdAt: "2026-11-28T08:00:00Z",
        },
        {
          id: id * 10 + 1,
          level: job.status === "failed" ? "error" : "warn",
          jobId: id,
          message: job.errorMessage ?? "Chapter 3 archive could not be opened",
          createdAt: "2026-11-28T08:05:00Z",
        },
      ];
    }
  );
  await page.route("**/api/jobs/*/dismiss", (route) => {
    const id = Number(new URL(route.request().url()).pathname.split("/")[3]);
    const job = jobs.find((entry) => entry.id === id)!;
    if (route.request().method() === "DELETE") {
      job.dismissedAt = null;
      return route.fulfill({ json: { ok: true } });
    }
    expect(route.request().method()).toBe("POST");
    job.dismissedAt ??= `2026-11-29T10:00:0${dismissed.length}.000Z`;
    dismissed.push(id);
    return route.fulfill({
      json: { ok: true, dismissedAt: job.dismissedAt },
    });
  });
  return dismissed;
}

test("dismissed tasks leave Needs attention and the sidebar but keep their history", async ({
  page,
}) => {
  const dismissed = await serveTasks(page);
  await page.goto("/jobs");
  const attentionTab = page.getByRole("tab", { name: /^Needs attention/ });
  await expect(attentionTab).toHaveAttribute("aria-selected", "true");
  await expect(sidebarAttention(page)).toHaveText("Needs attention · 3");
  await expect(
    page.getByText("2 failed · 1 with warnings", { exact: true })
  ).toBeVisible();

  // A failed task, straight from its row without opening details.
  await row(page, 302)
    .getByRole("button", {
      name: "Dismiss task #302: Evening collection",
      exact: true,
    })
    .click();
  await expect(row(page, 302)).toHaveCount(0);
  await expect(taskPanel(page)).toHaveCount(0);
  await expect(sidebarAttention(page)).toHaveText("Needs attention · 2");
  await expect(
    page.getByText("1 failed · 1 with warnings", { exact: true })
  ).toBeVisible();
  expect(dismissed).toEqual([302]);

  // A warning task, from inside its details: the panel stays on that task.
  await openTask(page, 301, anthology).click();
  const panel = taskPanel(page);
  await expect(panel.getByText("Completed with warnings")).toBeVisible();
  await panel.getByRole("button", { name: "Dismiss", exact: true }).click();
  await expect(sidebarAttention(page)).toHaveText("Needs attention · 1");
  await expect(panel.getByText(anthology).first()).toBeVisible();
  await expect(panel.getByText("Completed with warnings")).toBeVisible();
  await expect(
    panel.getByRole("button", { name: "Dismiss", exact: true })
  ).toHaveCount(0);
  await expect(page).toHaveURL(/job=301/);
  expect(dismissed).toEqual([302, 301]);
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(row(page, 301)).toHaveCount(0);

  await row(page, 303)
    .getByRole("button", { name: "Dismiss task #303: Magazines", exact: true })
    .click();
  await expect(page.getByText("All clear", { exact: true })).toBeVisible();
  await expect(sidebarAttention(page)).toHaveCount(0);

  // Finished keeps the original outcome, error and logs.
  await page.getByRole("tab", { name: /^Finished/ }).click();
  await expect(
    row(page, 301).getByText("Completed with warnings")
  ).toBeVisible();
  await expect(
    row(page, 302).getByText("Failed", { exact: true })
  ).toBeVisible();
  await expect(
    row(page, 303).getByText("Failed", { exact: true })
  ).toBeVisible();
  await openTask(page, 302, "Evening collection").click();
  await expect(
    panel.getByText("Provider search timed out").first()
  ).toBeVisible();
  await expect(panel.getByText("Logs (2)")).toBeVisible();
  await expect(
    panel.getByText("Starting task #302", { exact: true })
  ).toBeVisible();
  await expect(
    panel.getByRole("button", { name: "Remove from history" })
  ).toBeVisible();
  await page.keyboard.press("Escape");

  // All sorts dismissed tasks chronologically instead of pinning them first.
  await page.getByRole("tab", { name: /^All/ }).click();
  await expect.poll(() => listedIds(page)).toEqual([305, 303, 302, 301]);

  // Opening Tasks again no longer lands on an empty Needs attention tab.
  await page.goto("/jobs");
  await expect(page.getByRole("tab", { name: /^All/ })).toHaveAttribute(
    "aria-selected",
    "true"
  );
});

test("a dismissed task shows when it was dismissed and can be restored to Needs attention", async ({
  page,
}, testInfo) => {
  await serveTasks(page);
  await page.goto("/jobs");
  for (const [id, target] of [
    [301, anthology],
    [302, "Evening collection"],
  ] as const)
    await row(page, id)
      .getByRole("button", { name: `Dismiss task #${id}: ${target}` })
      .click();
  await expect(sidebarAttention(page)).toHaveText("Needs attention · 1");

  // Finished: the warning task keeps its outcome and says when it was dismissed.
  await page.getByRole("tab", { name: /^Finished/ }).click();
  await openTask(page, 301, anthology).click();
  const panel = taskPanel(page);
  await expect(panel.getByText("Completed with warnings")).toBeVisible();
  await expect(panel.getByText("Logs (2)")).toBeVisible();
  const indicator = panel.getByText(/^Dismissed /);
  await expect(indicator).toBeVisible();
  await expect(indicator.locator("time")).toHaveAttribute(
    "datetime",
    "2026-11-29T10:00:00.000Z"
  );
  await expect(
    panel.getByRole("button", { name: "Dismiss", exact: true })
  ).toHaveCount(0);
  const restore = panel.getByRole("button", {
    name: "Restore to Needs attention",
    exact: true,
  });
  if (testInfo.project.name === "mobile")
    expect((await restore.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await restore.click();
  await expect(sidebarAttention(page)).toHaveText("Needs attention · 2");
  await expect(indicator).toHaveCount(0);
  await expect(
    panel.getByRole("button", { name: "Dismiss", exact: true })
  ).toBeVisible();
  await expect(panel.getByText("Completed with warnings")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(row(page, 301)).toHaveCount(0);

  // All: the failed task keeps Retry and Remove from history; restore by keyboard.
  await page.getByRole("tab", { name: /^All/ }).click();
  await expect.poll(() => listedIds(page)).toEqual([303, 301, 305, 302]);
  await openTask(page, 302, "Evening collection").click();
  await expect(panel.getByText(/^Dismissed /)).toBeVisible();
  await expect(
    panel.getByText("Provider search timed out").first()
  ).toBeVisible();
  await expect(panel.getByText("Logs (2)")).toBeVisible();
  await expect(
    panel.getByRole("button", { name: "Remove from history" })
  ).toBeVisible();
  await panel
    .getByRole("button", { name: "Restore to Needs attention", exact: true })
    .focus();
  await page.keyboard.press("Enter");
  await expect(sidebarAttention(page)).toHaveText("Needs attention · 3");
  await expect(panel.getByText(/^Dismissed /)).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.getByRole("tab", { name: /^All/ }).hover();
  await expect.poll(() => listedIds(page)).toEqual([303, 302, 301, 305]);

  // Restoring persists: Tasks lands on Needs attention with all three again.
  await page.goto("/jobs");
  await expect(
    page.getByRole("tab", { name: /^Needs attention/ })
  ).toHaveAttribute("aria-selected", "true");
  await expect(sidebarAttention(page)).toHaveText("Needs attention · 3");
  await expect.poll(() => listedIds(page)).toEqual([303, 302, 301]);
});

test("attention tasks sort first under All until dismissed, and offer Dismiss on their rows there", async ({
  page,
}, testInfo) => {
  await serveTasks(page);
  await page.goto("/jobs?filter=all");
  await expect.poll(() => listedIds(page)).toEqual([303, 302, 301, 305]);
  await expect(
    row(page, 305).getByRole("button", { name: /^Dismiss/ })
  ).toHaveCount(0);
  const dismiss = row(page, 301).getByRole("button", {
    name: `Dismiss task #301: ${anthology}`,
    exact: true,
  });
  if (testInfo.project.name === "mobile")
    expect((await dismiss.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  // Keyboard users keep their place on the task once its Dismiss control is gone.
  await dismiss.focus();
  await page.keyboard.press("Enter");
  await expect(sidebarAttention(page)).toHaveText("Needs attention · 2");
  await expect(openTask(page, 301, anthology)).toBeFocused();
  await page.getByRole("tab", { name: /^All/ }).hover();
  await expect.poll(() => listedIds(page)).toEqual([303, 302, 305, 301]);
  await expect(
    row(page, 301).getByRole("button", { name: /^Dismiss/ })
  ).toHaveCount(0);
  await expect(
    row(page, 301).getByText("Completed with warnings")
  ).toBeVisible();
});

/** A Settled scan with a long log history, a recorded result and many affected series. */
async function serveLargeTask(page: Page) {
  const series = Array.from({ length: 40 }, (_, index) => ({
    id: 900 + index,
    name: `Archive volume ${index + 1}`,
  }));
  const job = {
    ...base,
    id: 410,
    type: "scan-new",
    payload: { libraryId: 7, requestedBy: "schedule" },
    status: "completed",
    result: { processed: 40, matched: 38, failed: 0, notes: "Batch finished" },
    errorMessage: null,
    context: { series, libraryId: 7, libraryName: "Doujinshi" },
  };
  const other = {
    ...base,
    id: 409,
    type: "match-series",
    payload: { seriesId: 12 },
    status: "completed",
    result: { processed: 1, matched: 1, failed: 0 },
    errorMessage: null,
    context: { series: [{ id: 12, name: "Evening collection" }] },
  };
  const logs = Array.from({ length: 400 }, (_, index) => ({
    id: 5000 + index,
    jobId: job.id,
    level: "info",
    message: `Scanned archive ${index + 1}`,
    createdAt: "2026-11-28T08:01:00Z",
  }));
  await page.route("**/api/jobs", (route) =>
    route.fulfill({ json: [job, other] })
  );
  await page.route("**/api/jobs/*", (route) => {
    const id = Number(new URL(route.request().url()).pathname.split("/").pop());
    if (id === job.id) return route.fulfill({ json: { job, logs } });
    if (id === other.id)
      return route.fulfill({ json: { job: other, logs: [] } });
    return route.fulfill({ status: 404, json: {} });
  });
}

/** The disclosure in the Task panel whose summary reads `label`. */
const disclosure = (panel: Locator, label: string | RegExp) =>
  panel.locator("details").filter({
    has: panel.page().locator("summary", { hasText: label }),
  });
/** Everything a disclosure has mounted besides its summary. */
const disclosureContent = (details: Locator) =>
  details.locator(":scope > :not(summary)");

test("a Settled task with a long history opens without mounting its collapsed sections", async ({
  page,
}) => {
  await serveLargeTask(page);
  await page.goto("/jobs?filter=all");
  await openTask(page, 410, "Doujinshi · 40 series").click();
  const panel = taskPanel(page);
  await expect(panel.getByText("Logs (400)")).toBeVisible();

  const sections = [
    { label: "Logs (400)", content: "Scanned archive 400" },
    { label: "Recorded result", content: "Batch finished" },
    { label: "Technical details", content: "scan-new · Task #410" },
    { label: "Affected series (40)", content: "· Series #939" },
  ];
  for (const { label } of sections)
    await expect(disclosureContent(disclosure(panel, label))).toHaveCount(0);

  for (const { label, content } of sections) {
    const details = disclosure(panel, label);
    await details.locator("summary").click();
    await expect(details.getByText(content, { exact: true })).toBeVisible();
    // Closing keeps what was mounted; reopening shows it straight away.
    await details.locator("summary").click();
    await expect(details).not.toHaveAttribute("open");
    await expect(details.getByText(content, { exact: true })).toBeAttached();
    await details.locator("summary").click();
    await expect(details.getByText(content, { exact: true })).toBeVisible();
  }
});

test("typing in Task search filters the list without re-rendering the open task", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name === "mobile",
    "Below 1280px Task details is a modal dialog over the search box."
  );
  await serveLargeTask(page);
  await page.goto("/jobs?filter=all");
  await openTask(page, 410, "Doujinshi · 40 series").click();
  const panel = taskPanel(page);
  const summary = panel.getByRole("heading", { name: "Summary", exact: true });
  await expect(summary).toBeVisible();
  await requestsSettled(page);
  const before = await renderStamp(summary);

  await page.getByLabel("Search tasks", { exact: true }).fill("Doujinshi");
  await expect(openTask(page, 409, "Evening collection")).toHaveCount(0);
  await expect(openTask(page, 410, "Doujinshi · 40 series")).toBeVisible();

  expect(await renderStamp(summary)).toBe(before);
});

async function serveDismissAllTasks(page: Page, fixtures: Job[]) {
  const jobs = structuredClone(fixtures);
  const calls = { dismissAll: 0 };
  await serveJobRoutes(page, () => jobs);
  // Registered last so it wins over the "/api/jobs/*" details route.
  await page.route("**/api/jobs/dismiss", (route) => {
    expect(route.request().method()).toBe("POST");
    calls.dismissAll++;
    let dismissed = 0;
    for (const job of jobs)
      if (
        !job.dismissedAt &&
        (job.status === "failed" ||
          (job.result as { warnings?: number } | null)?.warnings)
      ) {
        job.dismissedAt = "2026-11-29T10:00:00.000Z";
        dismissed++;
      }
    return route.fulfill({ json: { dismissed } });
  });
  return { calls, jobs };
}

const dismissAllContext = {
  series: [],
  libraryId: 7,
  libraryName: "Doujinshi",
};
const dismissAllClean = jobFixture({
  ...base,
  id: 410,
  type: "scan-new",
  result: { processed: 4 },
  context: dismissAllContext,
});
const dismissAllWarning = (id: number) =>
  jobFixture({
    ...base,
    id,
    type: "apply-series",
    // Older Apply & Sync tasks only kept a warning count for kept Protected Fields.
    result: { processed: 1, matched: 1, warnings: 1 },
    context: {
      ...dismissAllContext,
      series: [{ id, name: `Anthology ${id}` }],
    },
  });
const dismissAllFailed = jobFixture({
  ...base,
  id: 401,
  type: "scan-new",
  status: "failed",
  errorMessage: "Kavita did not answer the library scan",
  context: dismissAllContext,
});

test("Dismiss all clears a warnings-only Needs attention backlog", async ({
  page,
}, testInfo) => {
  const { calls } = await serveDismissAllTasks(page, [
    dismissAllClean,
    dismissAllWarning(409),
    dismissAllWarning(408),
    dismissAllWarning(407),
  ]);
  await page.goto("/jobs");
  await expect(
    page.getByRole("tab", { name: /^Needs attention/ })
  ).toHaveAttribute("aria-selected", "true");
  await expect(sidebarAttention(page)).toHaveText("Needs attention · 3");
  await expect(
    page.getByText("3 with warnings", { exact: true })
  ).toBeVisible();
  // There is nothing failed to permanently clear.
  await expect(
    page.getByRole("button", { name: "Clear failed", exact: true })
  ).toHaveCount(0);

  const dismissAll = page.getByRole("button", {
    name: "Dismiss all",
    exact: true,
  });
  if (testInfo.project.name === "mobile")
    expect((await dismissAll.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  // Keyboard users can reach and press it.
  await dismissAll.focus();
  await page.keyboard.press("Enter");

  await expect(page.getByText("All clear", { exact: true })).toBeVisible();
  await expect(sidebarAttention(page)).toHaveCount(0);
  await expect(page.getByText("3 tasks dismissed")).toBeVisible();
  expect(calls.dismissAll).toBe(1);

  // Dismissed tasks stay in history with their original outcome.
  await page.getByRole("tab", { name: /^Finished/ }).click();
  for (const id of [409, 408, 407])
    await expect(
      row(page, id).getByText("Completed with warnings")
    ).toBeVisible();
});

test("a failed Dismiss all puts every task back in Needs attention", async ({
  page,
}) => {
  const { jobs } = await serveDismissAllTasks(page, [
    dismissAllClean,
    dismissAllWarning(409),
    dismissAllWarning(408),
    dismissAllFailed,
  ]);
  // The server goes away mid-click, so the list cannot be refetched either.
  let down = false;
  await page.route("**/api/jobs", (route) =>
    down
      ? route.fulfill({ status: 503, json: { error: "Unavailable" } })
      : route.fulfill({ json: jobs })
  );
  await page.route("**/api/jobs/dismiss", (route) => {
    down = true;
    return route.fulfill({ status: 503, json: { error: "Unavailable" } });
  });
  await page.goto("/jobs");
  await expect(sidebarAttention(page)).toHaveText("Needs attention · 3");

  await page.getByRole("button", { name: "Dismiss all", exact: true }).click();
  await expect(page.getByText("Could not dismiss tasks")).toBeVisible();
  await expect(sidebarAttention(page)).toHaveText("Needs attention · 3");
  await expect(
    page.getByText("1 failed · 2 with warnings", { exact: true })
  ).toBeVisible();
  for (const id of [409, 408, 401]) await expect(row(page, id)).toBeVisible();
});
