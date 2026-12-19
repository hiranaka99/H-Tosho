import { expect, test, type Page, type Route } from "@playwright/test";
import type {
  DownloadEvent,
  DownloadLibraryState,
} from "../../src/lib/api/downloads";
import { downloadTask } from "./fixtures";

const manager = "/downloader?tab=downloads";

async function signIn(page: Page, path = "/") {
  await page.goto(path);
  await page.getByLabel("Username", { exact: true }).fill("upgrade-test");
  await page
    .getByLabel("Password", { exact: true })
    .fill("upgrade-test-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    page.getByRole("link", { name: "Skip to content" })
  ).toBeAttached();
}

test("Home leaves the first 150ms for landing requests before opening download events", async ({
  page,
}) => {
  await page.clock.install();
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1000);
  let streams = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/downloads/events") streams++;
  });
  await signIn(page);
  await page.clock.runFor(150);
  expect(streams).toBe(0);
  await page.clock.runFor(100);
  await expect.poll(() => streams).toBe(1);
});

async function sendFrame(page: Page, frame: DownloadEvent) {
  await page.waitForFunction(
    () => Reflect.get(window, "downloadStream") instanceof EventSource
  );
  await page.evaluate((data) => {
    const stream = Reflect.get(window, "downloadStream");
    stream.dispatchEvent(new MessageEvent("message", { data }));
  }, JSON.stringify(frame));
}

const progress = (tab: Page) =>
  tab.getByRole("progressbar", {
    name: "Download progress for Shared gallery",
  });

test("six tabs share one download stream and stay live when its tab closes", async ({
  context,
  page,
}) => {
  const connections: Page[] = [];
  context.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/downloads/events")
      connections.push(request.frame().page());
  });
  // Keep the real HTTP stream and its initial snapshot. The isolated server
  // runs no download workers, so inject subsequent frames at the browser edge.
  await context.addInitScript(() => {
    window.EventSource = class extends EventSource {
      constructor(url: string | URL, options?: EventSourceInit) {
        super(url, options);
        this.addEventListener(
          "message",
          () => Reflect.set(window, "downloadStream", this),
          { once: true }
        );
      }
    };
  });
  await signIn(page, manager);
  const task = downloadTask({
    id: 76,
    galleryId: "76",
    title: "Shared gallery",
  });
  await expect.poll(() => connections.length).toBe(1);
  await sendFrame(page, { type: "task", task });
  await expect(progress(page)).toHaveAttribute("aria-valuenow", "0");

  const followers = await Promise.all(
    Array.from({ length: 5 }, async () => {
      const tab = await context.newPage();
      await tab.goto(manager);
      return tab;
    })
  );
  const tabs = [page, ...followers];
  await Promise.all(
    tabs.map((tab) =>
      expect(progress(tab)).toHaveAttribute("aria-valuenow", "0")
    )
  );
  expect(connections).toHaveLength(1);
  await sendFrame(page, {
    type: "task",
    task: { ...task, revision: 2, progressCurrent: 7 },
  });
  await Promise.all(
    tabs.map((tab) =>
      expect(progress(tab)).toHaveAttribute("aria-valuenow", "7")
    )
  );
  await page.close();
  await expect.poll(() => connections.length).toBe(2);
  // The replacement stream's fresh, empty server snapshot clears the old task.
  await Promise.all(
    followers.map((tab) => expect(progress(tab)).toHaveCount(0))
  );
  const leader = connections[1];
  await sendFrame(leader, { type: "task", task });
  await Promise.all(
    followers.map((tab) => expect(progress(tab)).toBeVisible())
  );
  await sendFrame(leader, {
    type: "task",
    task: { ...completed(76), revision: 3, title: task.title },
  });
  await Promise.all(
    followers.map((tab) =>
      expect(
        tab.getByRole("status").filter({ hasText: "Download complete" })
      ).toContainText("Shared gallery")
    )
  );
  await sendFrame(leader, { type: "removed", ids: [76] });
  await Promise.all(
    followers.map((tab) =>
      expect(tab.getByRole("region", { name: /^Completed/ })).toHaveCount(0)
    )
  );
  expect(connections).toHaveLength(2);
});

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
