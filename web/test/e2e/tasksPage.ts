import type { Page } from "@playwright/test";
import type { Job, JobLog } from "../../src/lib/api/jobs";

/** Page helpers shared by the Tasks browser tests. */

/**
 * Serve `GET /api/jobs` and `GET /api/jobs/:id` from a live `jobs` array.
 * Optional `logsOf(id)` supplies log lines and honours `afterLogId` cursors.
 */
export async function serveJobRoutes(
  page: Page,
  jobs: () => readonly Job[],
  logsOf?: (id: number) => readonly JobLog[]
) {
  const detailRequests: string[] = [];
  await page.route("**/api/jobs", (route) => route.fulfill({ json: jobs() }));
  await page.route("**/api/jobs/*", (route) => {
    const url = new URL(route.request().url());
    const id = Number(url.pathname.split("/").pop());
    const job = jobs().find((entry) => entry.id === id);
    if (!job) return route.fulfill({ status: 404, json: {} });
    const cursor = url.searchParams.get("afterLogId");
    detailRequests.push(cursor === null ? `${id}` : `${id}>${cursor}`);
    const allLogs = logsOf?.(id) ?? [];
    const logs =
      cursor === null
        ? allLogs
        : allLogs.filter((log) => log.id > Number(cursor));
    return route.fulfill({ json: { job, logs } });
  });
  return detailRequests;
}

/** Task details: a non-modal side panel at 1280px and wider, a dialog below that. */
export const taskPanel = (page: Page) =>
  page
    .getByRole("dialog")
    .or(page.getByRole("complementary", { name: "Task details" }));

export const tasksList = (page: Page) => page.locator("#jobs-panel");

export const row = (page: Page, id: number) =>
  tasksList(page)
    .locator("article")
    .filter({ has: page.locator(`[data-task-open="${id}"]`) });

export const openTask = (page: Page, id: number, target: string) =>
  page.getByRole("button", {
    name: `View details for task #${id}: ${target}`,
    exact: true,
  });

/** The sidebar sits in the navigation drawer on narrow screens; read it in place. */
export const sidebarAttention = (page: Page) =>
  page.locator('nav[aria-label="Activity shortcuts"] button', {
    hasText: "Needs attention",
  });

/** The ids of the Tasks on screen, in order. */
export const listedIds = (page: Page) =>
  tasksList(page)
    .locator("[data-task-open]")
    .evaluateAll((buttons) =>
      buttons.map((button) => Number(button.getAttribute("data-task-open")))
    );
