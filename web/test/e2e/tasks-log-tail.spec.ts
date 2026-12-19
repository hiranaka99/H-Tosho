import { expect, test, type Page } from "@playwright/test";
import { sweepTargets } from "./prefetchIntent";

// At 1280px and wider Task details is a non-modal side panel; below that it is a dialog.
const taskPanel = (page: Page) =>
  page
    .getByRole("dialog")
    .or(page.getByRole("complementary", { name: "Task details" }));
const openTask = (page: Page, id: number, target: string) =>
  page.getByRole("button", {
    name: `View details for task #${id}: ${target}`,
    exact: true,
  });
const row = (page: Page, id: number) =>
  page
    .locator("#jobs-panel article")
    .filter({ has: page.locator(`[data-task-open="${id}"]`) });

const base = {
  payload: {},
  progressCurrent: 1,
  progressTotal: 4,
  result: null,
  errorMessage: null,
  createdAt: "2026-12-06T08:00:00Z",
  startedAt: "2026-12-06T08:00:00Z",
  finishedAt: null as string | null,
  dismissedAt: null,
};
const task = (id: number, libraryName: string, status: string) => ({
  ...base,
  id,
  type: "scan-new",
  status,
  finishedAt: status === "running" ? null : "2026-12-06T08:05:00Z",
  context: { series: [], libraryId: id, libraryName },
});
const line = (id: number, jobId: number, message: string) => ({
  id,
  jobId,
  level: "info",
  message,
  createdAt: "2026-12-06T08:01:00Z",
});

test.beforeEach(async ({ page }) => {
  await page.route("**/api/recommendations", (route) =>
    route.fulfill({
      json: {
        date: "2026-12-06",
        generatedAt: "2026-12-06T00:00:00Z",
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
});

/**
 * A stand-in for the jobs API that keeps each Task's log and honours the
 * `afterLogId` cursor. Records every detail request as `id` or `id>cursor`.
 */
async function serveTasks(
  page: Page,
  tasks: { job: ReturnType<typeof task>; logs: ReturnType<typeof line>[] }[]
) {
  const requests: string[] = [];
  await page.route("**/api/jobs", (route) =>
    route.fulfill({ json: tasks.map((entry) => entry.job) })
  );
  await page.route("**/api/jobs/*", (route) => {
    const url = new URL(route.request().url());
    const id = Number(url.pathname.split("/").pop());
    const entry = tasks.find((candidate) => candidate.job.id === id);
    if (!entry) return route.fulfill({ status: 404, json: {} });
    const cursor = url.searchParams.get("afterLogId");
    requests.push(cursor === null ? `${id}` : `${id}>${cursor}`);
    return route.fulfill({
      json: {
        job: entry.job,
        logs:
          cursor === null
            ? entry.logs
            : entry.logs.filter((log) => log.id > Number(cursor)),
      },
    });
  });
  return requests;
}

test("hovering or focusing a Task row loads its details before it is opened", async ({
  page,
}) => {
  const requests = await serveTasks(page, [
    { job: task(503, "Books", "completed"), logs: [] },
    {
      job: task(502, "Magazines", "completed"),
      logs: [line(20, 502, "Scanned Magazines")],
    },
    {
      job: task(501, "Doujinshi", "completed"),
      logs: [line(10, 501, "Scanned Doujinshi")],
    },
  ]);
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
  await page.waitForTimeout(300);
  expect(requests).toEqual(["502", "501", "503"]);
});

test("watching an active Task appends only new log lines, and keeps them once it Settles", async ({
  page,
}) => {
  const watched = {
    job: task(601, "Doujinshi", "running"),
    logs: [line(1, 601, "Scan started"), line(2, 601, "Reading folder 1")],
  };
  const requests = await serveTasks(page, [watched]);
  await page.goto("/jobs?filter=all&job=601");
  const panel = taskPanel(page);
  await expect(panel.getByText("Reading folder 1")).toBeVisible();

  watched.logs.push(
    line(3, 601, "Reading folder 2"),
    line(4, 601, "Reading folder 3")
  );
  await expect(panel.getByText("Reading folder 3")).toBeVisible();
  await expect(panel.getByText("Reading folder 1")).toHaveCount(1);
  await expect(panel.getByText("Reading folder 2")).toHaveCount(1);

  // Only the first load downloaded the history; every poll after it tailed.
  expect(requests[0]).toBe("601");
  expect(requests).toContain("601>2");
  for (const request of requests.slice(1)) expect(request).toMatch(/^601>\d+$/);

  watched.logs.push(line(5, 601, "Scan finished"));
  watched.job = task(601, "Doujinshi", "completed");
  await expect(panel.getByText("Logs (5)")).toBeVisible();
  expect(requests).toContain("601>4");
});
