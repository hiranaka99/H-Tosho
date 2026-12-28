import { expect, test, type Page, type Route } from "@playwright/test";
import { deferred } from "../deferred";
import { authenticate } from "./auth";
import { taskPanel, row } from "./tasksPage";
import { jobFixture, recommendationSet } from "./fixtures";
import type { Job } from "../../src/lib/api/jobs";

const retryButton = (page: Page, id: number) =>
  row(page, id).getByRole("button", { name: /^Retry/ });

const doujinshi = { series: [], libraryId: 7, libraryName: "Doujinshi" };
const base = {
  progressCurrent: 1,
  progressTotal: 1,
  createdAt: "2026-11-28T08:00:00Z",
  startedAt: "2026-11-28T08:00:00Z",
  finishedAt: "2026-11-28T08:05:00Z",
  context: doujinshi,
};
const fixture = (): Job[] => [
  jobFixture({
    ...base,
    id: 305,
    type: "scan-new",
    result: { processed: 4, failed: 0 },
  }),
  jobFixture({
    ...base,
    id: 303,
    type: "scan-new",
    status: "failed",
    errorMessage: "Kavita did not answer the library scan",
    context: { ...doujinshi, libraryId: 8, libraryName: "Magazines" },
  }),
  jobFixture({
    ...base,
    id: 302,
    type: "match-series",
    payload: { seriesId: 12 },
    status: "failed",
    errorMessage: "Provider search timed out",
    context: {
      ...doujinshi,
      series: [{ id: 12, name: "Evening collection" }],
    },
  }),
];

/** A request the test holds open until it chooses how the server answers. */
const gate = () => deferred<(route: Route) => Promise<void>>();

test.beforeEach(async ({ page }) => {
  await page.route("**/api/recommendations", (route) =>
    route.fulfill({
      json: recommendationSet(),
    })
  );
  await authenticate(page);
});

/**
 * A stateful stand-in for the jobs API. Each held request waits for the test
 * to answer it; `holdList` holds Task list refreshes the same way.
 */
async function serveTasks(page: Page, fixtures: Job[] = fixture()) {
  const jobs = structuredClone(fixtures);
  const server = {
    jobs,
    requests: [] as string[],
    holdList: null as ReturnType<typeof gate> | null,
    holds: new Map<string, ReturnType<typeof gate>>(),
  };
  const hold = async (key: string, route: Route, fallback: () => unknown) => {
    server.requests.push(key);
    const held = server.holds.get(key);
    if (held) return (await held.promise)(route);
    return route.fulfill({ json: fallback() });
  };
  await page.route("**/api/jobs", async (route) => {
    if (server.holdList) await (await server.holdList.promise)(route);
    else await route.fulfill({ json: jobs });
  });
  await page.route("**/api/jobs/*", (route) => {
    const id = Number(new URL(route.request().url()).pathname.split("/").pop());
    const index = jobs.findIndex((entry) => entry.id === id);
    if (route.request().method() === "DELETE")
      return hold(`remove ${id}`, route, () => {
        jobs.splice(index, 1);
        return { removed: 1 };
      });
    if (index === -1) return route.fulfill({ status: 404, json: {} });
    return route.fulfill({ json: { job: jobs[index], logs: [] } });
  });
  // Registered after "/api/jobs/*" so these win over the details route.
  await page.route("**/api/jobs/failed", (route) =>
    hold("clear failed", route, () => {
      const kept = jobs.filter((job) => job.status !== "failed");
      const removed = jobs.length - kept.length;
      jobs.splice(0, jobs.length, ...kept);
      return { removed };
    })
  );
  await page.route("**/api/jobs/*/retry", (route) => {
    const id = Number(new URL(route.request().url()).pathname.split("/")[3]);
    return hold(`retry ${id}`, route, () => {
      const retried = jobs.find((job) => job.id === id)!;
      const queued: Job = {
        ...retried,
        id: id + 100,
        status: "queued",
        errorMessage: null,
        startedAt: null,
        finishedAt: null,
      };
      jobs.unshift(queued);
      return { ok: true, id: queued.id };
    });
  });
  await page.route("**/api/jobs/*/cancel", (route) => {
    const id = Number(new URL(route.request().url()).pathname.split("/")[3]);
    return hold(`cancel ${id}`, route, () => ({ ok: true }));
  });
  return server;
}

const failWith = (message: string) => (route: Route) =>
  route.fulfill({ status: 500, json: { error: message } });

test("Clear failed removes the failed tasks before the server answers, and puts them back if it fails", async ({
  page,
}) => {
  const server = await serveTasks(page);
  const clear = gate();
  server.holds.set("clear failed", clear);
  await page.goto("/jobs?filter=failed");
  await expect(row(page, 303)).toBeVisible();
  await expect(row(page, 302)).toBeVisible();

  await page.getByRole("button", { name: "Clear failed", exact: true }).click();
  const dialog = page.getByRole("alertdialog", {
    name: "Clear all failed tasks?",
  });
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  await expect(dialog).toContainText("including dismissed ones");
  await dialog
    .getByRole("button", { name: "Clear failed tasks", exact: true })
    .click();

  // Still waiting on the server: the rows and the dialog are already gone.
  await expect(dialog).toHaveCount(0);
  await expect(row(page, 303)).toHaveCount(0);
  await expect(row(page, 302)).toHaveCount(0);
  await expect(page.locator("#jobs-panel-tab-failed")).toBeFocused();
  expect(server.requests).toEqual(["clear failed"]);

  clear.resolve(failWith("Database is locked"));
  await expect(
    page.getByText("Could not remove failed tasks").first()
  ).toBeVisible();
  await expect(row(page, 303)).toBeVisible();
  await expect(row(page, 302)).toBeVisible();
});

test("Remove from history closes the task before the server answers", async ({
  page,
}) => {
  const server = await serveTasks(page);
  const remove = gate();
  server.holds.set("remove 302", remove);
  await page.goto("/jobs?filter=failed");
  await page
    .getByRole("button", {
      name: "View details for task #302: Evening collection",
      exact: true,
    })
    .click();
  await taskPanel(page)
    .getByRole("button", { name: "Remove from history" })
    .click();
  const dialog = page.getByRole("alertdialog", {
    name: "Remove failed task #302?",
  });
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  await dialog
    .getByRole("button", { name: "Remove task", exact: true })
    .click();

  await expect(dialog).toHaveCount(0);
  await expect(row(page, 302)).toHaveCount(0);
  await expect(page).not.toHaveURL(/job=302/);
  await expect(row(page, 303)).toBeVisible();

  await expect(row(page, 303).locator("[data-task-open]")).toBeFocused();
  expect(server.requests).toEqual(["remove 302"]);
  remove.resolve((route) => {
    server.jobs.splice(
      server.jobs.findIndex((job) => job.id === 302),
      1
    );
    return route.fulfill({ json: { removed: 1 } });
  });
  await expect(page.getByText("Failed task removed").first()).toBeVisible();
  await expect(row(page, 302)).toHaveCount(0);
});

test("Cancelling returns to Remove and deleting the last failed task focuses the tab", async ({
  page,
}) => {
  const server = await serveTasks(
    page,
    fixture().filter((job) => job.id !== 302)
  );
  await page.goto("/jobs?filter=failed");
  await row(page, 303).locator("[data-task-open]").click();
  const remove = taskPanel(page).getByRole("button", {
    name: "Remove from history",
  });
  const dialog = page.getByRole("alertdialog", {
    name: "Remove failed task #303?",
  });
  await remove.click();
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(remove).toBeFocused();
  expect(server.requests).toEqual([]);

  await remove.press("Enter");
  await dialog
    .getByRole("button", { name: "Remove task", exact: true })
    .press("Enter");
  await expect(row(page, 303)).toHaveCount(0);
  await expect(page).not.toHaveURL(/job=303/);
  await expect(page.locator("#jobs-panel-tab-failed")).toBeFocused();
  expect(server.requests).toEqual(["remove 303"]);
});

test("Retry finishes without waiting for the Task list to refresh", async ({
  page,
}) => {
  const server = await serveTasks(page);
  await page.goto("/jobs?filter=failed");
  await expect(row(page, 303)).toBeVisible();
  const refresh = gate();
  server.holdList = refresh;

  await retryButton(page, 303).click();
  await expect(
    page.getByText("Retry queued as task #403").first()
  ).toBeVisible();
  await expect(page).toHaveURL(/filter=active/);
  await expect(page).toHaveURL(/job=403/);

  server.holdList = null;
  refresh.resolve((route) => route.fulfill({ json: server.jobs }));
  await expect(row(page, 403)).toBeVisible();
});

test("each task tracks its own Retry, leaving other rows' controls available", async ({
  page,
}) => {
  const server = await serveTasks(page);
  const first = gate();
  const second = gate();
  server.holds.set("retry 303", first);
  server.holds.set("retry 302", second);
  await page.goto("/jobs?filter=failed");

  await retryButton(page, 303).click();
  await expect(retryButton(page, 303)).toHaveText("Retrying…");
  await expect(retryButton(page, 303)).toBeDisabled();
  await expect(retryButton(page, 302)).toBeEnabled();
  await expect(retryButton(page, 302)).toHaveText("Retry");

  await retryButton(page, 302).click();
  await expect(retryButton(page, 302)).toHaveText("Retrying…");
  await expect(retryButton(page, 303)).toHaveText("Retrying…");
  expect(server.requests).toEqual(["retry 303", "retry 302"]);

  first.resolve(failWith("Task is busy"));
  await expect(page.getByText("Could not retry task").first()).toBeVisible();
  await expect(retryButton(page, 303)).toHaveText("Retry");
  await expect(retryButton(page, 302)).toHaveText("Retrying…");
  second.resolve(failWith("Task is busy"));
  await expect(retryButton(page, 302)).toHaveText("Retry");
});

test("Stop finishes without waiting for the Task list to refresh", async ({
  page,
}) => {
  const server = await serveTasks(page, [
    jobFixture({
      ...base,
      id: 306,
      type: "scan-new",
      status: "running",
      progressCurrent: 1,
      progressTotal: 4,
      finishedAt: null,
    }),
  ]);
  await page.goto("/jobs?filter=active");
  await row(page, 306)
    .getByRole("button", { name: "Stop task #306: Doujinshi", exact: true })
    .click();
  const refresh = gate();
  server.holdList = refresh;
  await row(page, 306)
    .getByRole("button", { name: "Stop task", exact: true })
    .click();

  await expect(page.getByText("Stop requested").first()).toBeVisible();
  await expect(
    row(page, 306).getByRole("button", { name: "Stop task", exact: true })
  ).toHaveCount(0);
  expect(server.requests).toEqual(["cancel 306"]);

  server.holdList = null;
  refresh.resolve((route) => route.fulfill({ json: server.jobs }));
});

test("a Stop requested from the sidebar shows as pending on the Tasks page", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "the sidebar sits beside the Tasks page only on wide screens"
  );
  const server = await serveTasks(page, [
    jobFixture({
      ...base,
      id: 306,
      type: "scan-new",
      status: "running",
      progressCurrent: 1,
      progressTotal: 4,
      finishedAt: null,
    }),
  ]);
  const cancel = gate();
  server.holds.set("cancel 306", cancel);
  await page.goto("/jobs?filter=active");
  await page
    .getByRole("button", { name: "Cancel Scan new series", exact: true })
    .click();
  await row(page, 306)
    .getByRole("button", { name: "Stop task #306: Doujinshi", exact: true })
    .click();

  await expect(
    row(page, 306).getByRole("button", { name: "Stop task", exact: true })
  ).toBeDisabled();
  expect(server.requests).toEqual(["cancel 306"]);

  cancel.resolve((route) => route.fulfill({ json: { ok: true } }));
  await expect(
    row(page, 306).getByRole("button", { name: "Stop task", exact: true })
  ).toBeEnabled();
});

test("Escape closes the open Task and keeps the filter chosen meanwhile", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name === "mobile",
    "Below 1280px Task details is a modal dialog over the filters."
  );
  await serveTasks(page);
  await page.goto("/jobs?filter=all");
  await page.locator('[data-task-open="303"]').first().click();
  await expect(taskPanel(page)).toBeVisible();
  const attention = page.getByRole("tab", { name: /^Needs attention/ });
  await attention.click();
  await expect(attention).toHaveAttribute("aria-selected", "true");

  await page.keyboard.press("Escape");
  await expect(taskPanel(page)).toHaveCount(0);
  await expect(attention).toHaveAttribute("aria-selected", "true");
});
