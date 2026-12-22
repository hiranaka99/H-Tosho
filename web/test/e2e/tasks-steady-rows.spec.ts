import { expect, test, type Page } from "@playwright/test";
import { jobFixture, recommendationSet } from "./fixtures";
import type { Job } from "../../src/lib/api/jobs";

const tasksList = (page: Page) => page.locator("#jobs-panel");
const row = (page: Page, id: number) =>
  tasksList(page)
    .locator("article")
    .filter({ has: page.locator(`[data-task-open="${id}"]`) });
const listedIds = async (page: Page) =>
  (
    await tasksList(page)
      .locator("[data-task-open]")
      .evaluateAll((buttons) =>
        buttons.map((button) => button.getAttribute("data-task-open"))
      )
  ).map(Number);
const coverSrc = (page: Page, id: number) =>
  row(page, id).locator("img").getAttribute("src");

const evening = { id: 12, name: "Evening collection" };
const anthology = { id: 11, name: "Summer anthology" };

/** A sync for one series that is still running, behind two finished Tasks. */
function fixture(): Job[] {
  return [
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
}

/** Serves the Task list; `settle()` finishes the running sync on the next poll. */
async function serveTasks(page: Page) {
  const jobs = fixture();
  await page.route("**/api/jobs", (route) => route.fulfill({ json: jobs }));
  await page.route("**/api/kavita/series/*/cover*", (route) =>
    route.fulfill({
      contentType: "image/png",
      body: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
        "base64"
      ),
    })
  );
  return {
    settle() {
      const sync = jobs.find((job) => job.id === 401)!;
      sync.status = "completed";
      sync.progressCurrent = 4;
      sync.finishedAt = "2026-11-28T08:20:00Z";
      sync.result = { processed: 1, matched: 1, failed: 0, coverUpdated: true };
    },
  };
}

test.beforeEach(async ({ page }) => {
  await page.route("**/api/recommendations", (route) =>
    route.fulfill({ json: recommendationSet() })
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

test("rows hold their order under the pointer while a Task runs and catch up when it leaves", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "Needs a mouse pointer.");
  const tasks = await serveTasks(page);
  await page.goto("/jobs?filter=all");
  await expect.poll(() => listedIds(page)).toEqual([401, 405, 404]);

  await row(page, 405).hover();
  const runningCover = await coverSrc(page, 401);
  tasks.settle();
  // The next poll lands: the finished sync shows a fresh cover…
  await expect
    .poll(() => coverSrc(page, 401), { timeout: 10_000 })
    .not.toBe(runningCover);
  // …while the row stays where the pointer found it.
  expect(await listedIds(page)).toEqual([401, 405, 404]);

  await page.mouse.move(0, 0);
  await expect.poll(() => listedIds(page)).toEqual([405, 404, 401]);
});

test("Tasks for one series share a cover URL until a cover-changing Task Settles", async ({
  page,
}) => {
  const tasks = await serveTasks(page);
  await page.goto("/jobs?filter=all");
  await expect(row(page, 401)).toBeVisible();

  const shared = await coverSrc(page, 401);
  expect(shared).toMatch(/^\/api\/kavita\/series\/12\/cover\?v=/);
  expect(await coverSrc(page, 405)).toBe(shared);
  expect(await coverSrc(page, 404)).toMatch(
    /^\/api\/kavita\/series\/11\/cover\?v=/
  );
  const otherSeries = await coverSrc(page, 404);

  tasks.settle();
  await expect
    .poll(() => coverSrc(page, 401), { timeout: 10_000 })
    .not.toBe(shared);
  const refreshed = await coverSrc(page, 401);
  expect(await coverSrc(page, 405)).toBe(refreshed);
  expect(await coverSrc(page, 404)).toBe(otherSeries);
});
