import { expect, type Page } from "@playwright/test";
import { test } from "./webApp";
import type {
  WatchedSearch,
  WatchedSearchFolder,
} from "../../../server/src/contracts/following";
import { authenticate } from "./auth";

test.describe.configure({ mode: "serial" });

let watchId: number | undefined;
let folderIds: number[] = [];

async function currentWatch(page: Page): Promise<WatchedSearch> {
  const response = await page.request.get(`/api/watched-searches/${watchId}`);
  expect(response.ok()).toBeTruthy();
  return response.json();
}

test.beforeEach(async ({ page }, testInfo) => {
  watchId = undefined;
  folderIds = [];
  await authenticate(page);
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "Home", exact: true })
  ).toBeVisible();
  for (const name of ["Artists", "Favorites"]) {
    const response = await page.request.post("/api/watched-search-folders", {
      data: { name: `${name} ${testInfo.project.name}` },
    });
    expect(response.ok()).toBeTruthy();
    folderIds.push(((await response.json()) as WatchedSearchFolder).id);
  }
  const added = await page.request.post("/api/watched-searches", {
    data: {
      source: "hitomi",
      query: `artist:folder-move-${testInfo.project.name}`,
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
  const folders = (await (
    await page.request.get("/api/watched-search-folders")
  ).json()) as WatchedSearchFolder[];
  for (const folder of folders.filter((item) => folderIds.includes(item.id))) {
    expect(
      (
        await page.request.delete(`/api/watched-search-folders/${folder.id}`, {
          data: { expectedRevision: folder.revision },
        })
      ).ok()
    ).toBeTruthy();
  }
});

test("the move button and Edit open a folder selector usable by keyboard and touch", async ({
  page,
  isMobile,
}) => {
  const row = page.locator(`[data-watched-search-id="${watchId}"]`);
  // The move button is hidden on touch, where Edit carries the folder choice.
  const handle = row.getByRole(
    "button",
    isMobile ? { name: /^Edit watch/ } : { name: /^Move watch/ }
  );
  if (isMobile) await handle.tap();
  else {
    await handle.focus();
    await handle.press("Enter");
  }
  const editor = row.getByRole("form");
  await editor
    .getByLabel("Folder", { exact: true })
    .selectOption(String(folderIds[0]));
  await editor.getByRole("button", { name: "Save watch", exact: true }).click();
  await expect(editor).toHaveCount(0);
  await expect(
    page.locator(
      `[data-watch-folder-id="${folderIds[0]}"] [data-watched-search-id="${watchId}"]`
    )
  ).toBeVisible();
  const group = page.locator(`[data-watch-folder-id="${folderIds[0]}"]`);
  await expect(
    group.locator(`[data-watched-search-id="${watchId}"]`)
  ).toBeVisible();
  await expect(
    page
      .locator('[data-watch-folder-id="unfiled"]')
      .locator(`[data-watched-search-id="${watchId}"]`)
  ).toHaveCount(0);
  await expect(row).toContainText("Not checked yet");
  await expect(row).toContainText(/Every \d+ (min|hours?)/);
  await expect
    .poll(async () => (await currentWatch(page)).folderId)
    .toBe(folderIds[0]);
  await expect(row.getByRole("button", { name: /^Edit watch/ })).toBeFocused();
  await expect(row.getByRole("button", { name: /^Check once/ })).toHaveCount(0);
  const actions = row.locator("[data-watch-actions]");
  const edit = actions.getByRole("button", { name: /^Edit watch/ });
  const pause = actions.getByRole("button", { name: /^Pause watch/ });
  await expect(edit).toHaveText("");
  await expect(edit).toHaveAttribute("title", "Edit watch");
  await expect(pause).toHaveText("");
  await expect(pause).toHaveAttribute("title", "Pause watch");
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
  await expect(resume).toHaveAttribute("title", "Resume watch");
  await expect
    .poll(async () => (await currentWatch(page)).pausedAt)
    .not.toBeNull();
  await expect(resume).toBeEnabled();
  await resume.click();
  await expect(pause).toHaveAttribute("aria-pressed", "false");
  await expect.poll(async () => (await currentWatch(page)).pausedAt).toBeNull();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth
    )
  ).toBeTruthy();
});
