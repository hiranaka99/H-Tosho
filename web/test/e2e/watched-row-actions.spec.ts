import { expect, type Page } from "@playwright/test";
import { test } from "./webApp";
import type { WatchedSearch } from "../../../server/src/contracts/following";
import { authenticate } from "./auth";
import { expectNoSidewaysScroll } from "./overflow";

test.describe.configure({ mode: "serial" });

let watchId: number | undefined;

async function currentWatch(page: Page): Promise<WatchedSearch> {
  const response = await page.request.get(`/api/watched-searches/${watchId}`);
  expect(response.ok()).toBeTruthy();
  return response.json();
}

test.beforeEach(async ({ page }, testInfo) => {
  watchId = undefined;
  await authenticate(page);
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "Home", exact: true })
  ).toBeVisible();
  const added = await page.request.post("/api/watched-searches", {
    data: {
      source: "hitomi",
      query: `artist:row-actions-${testInfo.project.name}`,
    },
  });
  expect(added.ok()).toBeTruthy();
  watchId = ((await added.json()) as WatchedSearch).id;
  await page.goto("/downloader?tab=watched");
  await page.getByRole("button", { name: /^Manage watches/ }).click();
  await expect(
    page.locator(`[data-watched-search-id="${watchId}"]`)
  ).toBeVisible();
});

test.afterEach(async ({ page }) => {
  if (watchId !== undefined) {
    const watch = await currentWatch(page);
    expect(
      (
        await page.request.delete(`/api/watched-searches/${watch.id}`, {
          data: { expectedRevision: watch.revision },
        })
      ).ok()
    ).toBeTruthy();
  }
});

test("Edit and Pause work by keyboard and touch and keep focus", async ({
  page,
  isMobile,
}) => {
  const row = page.locator(`[data-watched-search-id="${watchId}"]`);
  const handle = row.getByRole("button", { name: /^Edit watch/ });
  if (isMobile) await handle.tap();
  else {
    await handle.focus();
    await handle.press("Enter");
  }
  const editor = row.getByRole("form");
  await editor.getByLabel("Watch name", { exact: true }).fill("Row actions");
  await editor.getByRole("button", { name: "Save watch", exact: true }).click();
  await expect(editor).toHaveCount(0);
  await expect(row).toContainText("Not checked yet");
  await expect(row).toContainText(/Every \d+ (min|hours?)/);
  await expect
    .poll(async () => (await currentWatch(page)).displayName)
    .toBe("Row actions");
  await expect(row.getByRole("button", { name: /^Edit watch/ })).toBeFocused();
  await expect(row.getByRole("button", { name: /^Check once/ })).toHaveCount(0);
  const actions = row.locator("[data-watch-actions]");
  const edit = actions.getByRole("button", { name: /^Edit watch/ });
  const pause = actions.getByRole("button", { name: /^Pause watch/ });
  await expect(edit).toHaveText("");
  if (!isMobile) {
    await edit.hover();
    await expect(page.getByRole("tooltip")).toHaveText("Edit watch");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    await expect(edit).toBeVisible();
  }
  await expect(pause).toHaveText("");
  await expect(pause).toBeVisible();
  const placement = await row.evaluate((element) => ({
    top: element.getBoundingClientRect().top,
    actions: element
      .querySelector("[data-watch-actions]")!
      .getBoundingClientRect().top,
  }));
  expect(placement.actions - placement.top).toBeLessThan(20);
  await pause.focus();
  await pause.press("Enter");
  const resume = actions.getByRole("button", { name: /^Resume watch/ });
  await expect(resume).toHaveAttribute("aria-pressed", "true");
  await expect(resume).toBeVisible();
  await expect
    .poll(async () => (await currentWatch(page)).pausedAt)
    .not.toBeNull();
  await expect(resume).toBeEnabled();
  await resume.click();
  await expect(pause).toHaveAttribute("aria-pressed", "false");
  await expect.poll(async () => (await currentWatch(page)).pausedAt).toBeNull();
  await expectNoSidewaysScroll(page.locator("html"));
});
