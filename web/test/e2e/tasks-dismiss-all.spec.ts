import { expect, test, type Page } from "@playwright/test";
import { authenticate } from "./auth";
import { row, sidebarAttention } from "./tasksPage";
import { jobFixture, recommendationSet } from "./fixtures";
import type { Job } from "../../src/lib/api/jobs";

const base = {
  createdAt: "2026-11-28T08:00:00Z",
  startedAt: "2026-11-28T08:00:00Z",
  finishedAt: "2026-11-28T08:05:00Z",
};
const context = { series: [], libraryId: 7, libraryName: "Doujinshi" };
const clean = jobFixture({
  ...base,
  id: 410,
  type: "scan-new",
  result: { processed: 4 },
  context,
});
const warning = (id: number) =>
  jobFixture({
    ...base,
    id,
    type: "apply-series",
    // Older Apply & Sync tasks only kept a warning count for kept Protected Fields.
    result: { processed: 1, matched: 1, warnings: 1 },
    context: { ...context, series: [{ id, name: `Anthology ${id}` }] },
  });
const failed = jobFixture({
  ...base,
  id: 401,
  type: "scan-new",
  status: "failed",
  errorMessage: "Kavita did not answer the library scan",
  context,
});

test.beforeEach(async ({ page }) => {
  await page.route("**/api/recommendations", (route) =>
    route.fulfill({
      json: recommendationSet(),
    })
  );
  await authenticate(page);
});

/** A stateful stand-in for the jobs API, with a bulk dismiss that persists. */
async function serveTasks(page: Page, fixtures: Job[]) {
  // A copy, so one test's dismissals never leak into the next.
  const jobs = structuredClone(fixtures);
  const calls = { dismissAll: 0 };
  await page.route("**/api/jobs", (route) => route.fulfill({ json: jobs }));
  await page.route("**/api/jobs/*", (route) => {
    const id = Number(new URL(route.request().url()).pathname.split("/").pop());
    const job = jobs.find((entry) => entry.id === id);
    if (!job) return route.fulfill({ status: 404, json: {} });
    return route.fulfill({ json: { job, logs: [] } });
  });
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

test("Dismiss all clears a warnings-only Needs attention backlog", async ({
  page,
}, testInfo) => {
  const { calls } = await serveTasks(page, [
    clean,
    warning(409),
    warning(408),
    warning(407),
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
  const { jobs } = await serveTasks(page, [
    clean,
    warning(409),
    warning(408),
    failed,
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
