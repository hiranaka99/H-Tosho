import { expect, type Page } from "@playwright/test";
import { test } from "./webApp";
import type { NotificationSettings } from "../../../server/src/contracts/notifications";
import type { WatchedSearch } from "../../../server/src/contracts/following";
import { E2E_ORIGIN } from "../e2ePort.ts";
import { authenticate } from "./auth";
import { recommendationSet } from "./fixtures";

test.describe.configure({ mode: "serial" });

let originalSettings: NotificationSettings | undefined;
test.afterEach(async ({ page }, testInfo) => {
  await page.request.delete(`/api/__test/discord/${testInfo.project.name}`);
  if (originalSettings) {
    const current = (await (await page.request.get("/api/settings")).json())
      .notifications;
    expect(
      (
        await page.request.put("/api/settings/notifications", {
          data: {
            notifications: originalSettings,
            expectedRevision: current.revision,
          },
        })
      ).ok()
    ).toBeTruthy();
    originalSettings = undefined;
  }
});

async function runFixtureCheck(page: Page, id: number) {
  const response = await page.request.post("/api/watched-searches/check", {
    data: { watchIds: [id] },
  });
  expect(response.status()).toBe(202);
  const { id: jobId } = await response.json();
  await expect
    .poll(
      async () =>
        (await (await page.request.get(`/api/jobs/${jobId}`)).json()).job.status
    )
    .toBe("completed");
  await page.reload();
  await page.getByRole("button", { name: /^Manage watches/ }).click();
  return jobId as number;
}

test("a new find is posted to Discord once, and its Task says so", async ({
  page,
}, testInfo) => {
  test.setTimeout(90_000);
  const project = testInfo.project.name,
    query = `artist:e2e-discord-${project}`;
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/api/recommendations", (route) =>
    route.fulfill({
      json: recommendationSet(),
    })
  );
  await page.route("**/api/downloads/library-matches", (route) =>
    route.fulfill({ json: { reports: [], warnings: [] } })
  );
  await authenticate(page);
  originalSettings = (await (await page.request.get("/api/settings")).json())
    .notifications;
  expect(
    (
      await page.request.put("/api/settings/notifications", {
        data: {
          notifications: {
            ...originalSettings,
            discord: {
              enabled: true,
              webhookUrl: `${E2E_ORIGIN}/__fixture/discord/${project}`,
            },
          },
          expectedRevision: originalSettings!.revision,
        },
      })
    ).ok()
  ).toBeTruthy();

  const added = await page.request.post("/api/watched-searches", {
    data: { source: "hitomi", query },
  });
  const watch = (await added.json()) as WatchedSearch;
  await page.goto("/downloader?tab=watched");
  await page.getByRole("button", { name: /^Manage watches/ }).click();
  const row = page.locator(`[data-watched-search-id="${watch.id}"]`);
  await row
    .getByRole("button", { name: `Edit watch ${query}`, exact: true })
    .click();
  const editor = row.getByRole("form");
  expect(
    await editor
      .getByLabel("Notification delivery", { exact: true })
      .locator("option")
      .evaluateAll((options) =>
        options.map((option) => (option as HTMLOptionElement).value)
      )
  ).toEqual(["in-app", "immediate"]);
  await editor
    .getByRole("button", { name: "Cancel edit", exact: true })
    .click();

  await runFixtureCheck(page, watch.id);
  const checkId = await runFixtureCheck(page, watch.id);
  const checked = (
    await (await page.request.get(`/api/jobs/${checkId}`)).json()
  ).job;
  expect(checked.result.newGalleries).toBe(1);
  expect(checked.result.notified).toBe(1);
  expect(
    (
      await (
        await page.request.get(`/api/__test/discord/${project}/posts`)
      ).json()
    ).length
  ).toBe(1);
  // Check status and its Task link live on the Following page, beside the inbox.
  await page.getByRole("button", { name: "Close dialog", exact: true }).click();
  await page.getByRole("link", { name: "View check", exact: true }).click();
  const task = page
    .getByRole("dialog")
    .or(page.getByRole("complementary", { name: "Task details" }));
  await expect(task).toContainText("1 Discord notifications sent");
  // Collapsed Logs mount on first open.
  await task.locator("summary", { hasText: /^Logs \(/ }).click();
  await expect(task).toContainText("Discord notification sent for");
  expect(errors).toEqual([]);
});
