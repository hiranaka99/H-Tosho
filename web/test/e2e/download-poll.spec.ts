import { expect, test, type Page, type Route } from "@playwright/test";
import type { DownloadLibraryState } from "../../src/lib/api";
import { downloadTask } from "./fixtures";

const manager = "/downloader?tab=downloads";

async function signIn(page: Page) {
  await page.goto("/");
  await page.getByLabel("Username", { exact: true }).fill("upgrade-test");
  await page
    .getByLabel("Password", { exact: true })
    .fill("upgrade-test-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Home", exact: true })
  ).toBeVisible();
}

const completed = (id: number) =>
  downloadTask({
    id,
    galleryId: String(id),
    title: `Sample download ${id}`,
    status: "completed",
    outputPath: `/downloads/sample-${id}.cbz`,
    finishedAt: "2026-11-15T10:00:00Z",
  });

async function mockCompletedDownloads(page: Page, ids: number[]) {
  await page.route("**/api/downloads/events", (route) => route.abort());
  await page.route("**/api/downloads", (route) =>
    route.fulfill({ json: ids.map(completed) })
  );
}

function requestedIds(route: Route) {
  const url = new URL(route.request().url());
  return (url.searchParams.get("ids") ?? "").split(",").map(Number);
}

test("expanding completed downloads checks only IDs missing from the library cache", async ({
  page,
}) => {
  await signIn(page);
  await mockCompletedDownloads(page, [6, 5, 4, 3, 2, 1]);
  const requests: number[][] = [];
  await page.route("**/api/downloads/library?*", (route) => {
    requests.push(requestedIds(route));
    return route.fulfill({ json: {} });
  });
  await page.goto(manager);
  await expect.poll(() => requests).toEqual([[6, 5, 4, 3, 2]]);

  await page.getByRole("button", { name: "Show all 6" }).click();
  await expect(
    page.getByText("Sample download 1", { exact: true })
  ).toBeVisible();
  await expect.poll(() => requests).toEqual([[6, 5, 4, 3, 2], [1]]);
});

test("library polling follows only importing downloads until every import settles", async ({
  page,
}) => {
  await signIn(page);
  await page.clock.install();
  await mockCompletedDownloads(page, [3, 2, 1]);
  const statuses: Record<number, DownloadLibraryState> = {
    1: { state: "imported", jobId: 11, series: [], review: false },
    2: { state: "importing", jobId: 12 },
    3: { state: "importing", jobId: 13 },
  };
  const requests: number[][] = [];
  await page.route("**/api/downloads/library?*", (route) => {
    const ids = requestedIds(route);
    requests.push(ids);
    return route.fulfill({
      json: Object.fromEntries(ids.map((id) => [id, statuses[id]])),
    });
  });

  await page.goto(manager);
  const importing = page.getByText("Importing into Kavita…", { exact: false });
  await expect(importing).toHaveCount(2);
  expect(requests).toEqual([[3, 2, 1]]);

  statuses[2] = { state: "imported", jobId: 12, series: [], review: false };
  await page.clock.fastForward(4000);
  await expect
    .poll(() =>
      requests
        .slice(1)
        .flat()
        .toSorted((a, b) => a - b)
    )
    .toEqual([2, 3]);
  await expect(importing).toHaveCount(1);

  const beforeLastPoll = requests.length;
  statuses[3] = { state: "failed", jobId: 13, message: null };
  await page.clock.fastForward(4000);
  await expect(importing).toHaveCount(0);
  expect(requests.slice(beforeLastPoll)).toEqual([[3]]);

  const afterLastPoll = requests.length;
  await page.clock.fastForward(8000);
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(requests).toHaveLength(afterLastPoll);
});

test("a silent event stream falls back to the REST download snapshot within 1.5 seconds", async ({
  page,
}) => {
  await signIn(page);
  const now = new Date();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(now.getTime() + 1000);

  // Hold the SSE request open without delivering the first snapshot.
  await page.route("**/api/downloads/events", () => {});
  let snapshots = 0;
  await page.route("**/api/downloads", (route) => {
    snapshots++;
    return route.fulfill({ json: [completed(1)] });
  });
  const stream = page.waitForRequest("**/api/downloads/events");
  await page.goto(manager);
  await stream;

  await page.clock.runFor(1199);
  expect(snapshots).toBe(0);
  await page.clock.runFor(301);
  await expect.poll(() => snapshots).toBe(1);
  await page.clock.resume();
  await expect(
    page.getByText("Sample download 1", { exact: true })
  ).toBeVisible();
});
