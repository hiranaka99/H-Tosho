import { expect, type Locator, type Page, type Route } from "@playwright/test";
import { test } from "./webApp";
import type {
  WatchedSearch,
  WatchedSearchFolder,
} from "../../../server/src/contracts/following";

// Watch and folder edits show at once, before their request settles, and
// write the server's answer into the cache instead of refetching the lists.

let watchIds: number[] = [];
let folderIds: number[] = [];

/** Holds matching requests until released, so the UI can be read mid-flight. */
async function holdRequests(
  page: Page,
  match: (method: string, pathname: string) => boolean
) {
  const held: Route[] = [];
  let release = false;
  await page.route(
    (url) => url.pathname.startsWith("/api/watched-search"),
    async (route) => {
      const request = route.request();
      if (!match(request.method(), new URL(request.url()).pathname))
        return route.fallback();
      if (release) return route.fallback();
      held.push(route);
    }
  );
  return {
    started: () => expect.poll(() => held.length).toBeGreaterThan(0),
    release: async () => {
      release = true;
      await Promise.all(held.splice(0).map((route) => route.fallback()));
    },
    fail: async (status: number, error: string) => {
      release = true;
      await Promise.all(
        held
          .splice(0)
          .map((route) => route.fulfill({ status, json: { error } }))
      );
    },
  };
}

/** Counts the watch and folder listing GETs, which an edit should not need. */
function countListingReads(page: Page) {
  const reads: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (
      request.method() === "GET" &&
      (pathname === "/api/watched-searches" ||
        pathname === "/api/watched-search-folders")
    )
      reads.push(pathname);
  });
  return reads;
}

async function dragWatch(page: Page, handle: Locator, destination: Locator) {
  // Native mouse coordinates must be measured after the side sheet settles.
  await expect
    .poll(() =>
      handle.evaluate(
        (element) =>
          !element
            .closest(".sheet-content")
            ?.getAnimations()
            .some((animation) => animation.playState === "running")
      )
    )
    .toBe(true);
  await handle.hover();
  const bounds = await handle.boundingBox();
  expect(bounds).not.toBeNull();
  await page.mouse.down();
  await page.mouse.move(
    bounds!.x + bounds!.width / 2 + 10,
    bounds!.y + bounds!.height / 2,
    { steps: 5 }
  );
  await destination.hover();
  await destination.hover();
  await page.mouse.up();
}

/** Folder saves: create, rename, reorder and delete. */
function folderWrites(method: string, pathname: string) {
  return method !== "GET" && pathname.startsWith("/api/watched-search-folders");
}

async function watchById(page: Page, id: number): Promise<WatchedSearch> {
  const response = await page.request.get(`/api/watched-searches/${id}`);
  expect(response.ok()).toBeTruthy();
  return response.json();
}

async function folderList(page: Page): Promise<WatchedSearchFolder[]> {
  const response = await page.request.get("/api/watched-search-folders");
  expect(response.ok()).toBeTruthy();
  return response.json();
}

test.beforeEach(async ({ page }, testInfo) => {
  watchIds = [];
  folderIds = [];
  const project = testInfo.project.name;
  await expect(
    await page.request.post("/api/auth/login", {
      data: { username: "upgrade-test", password: "upgrade-test-password" },
    })
  ).toBeOK();
  for (const name of ["Optimistic A", "Optimistic B"]) {
    const response = await page.request.post("/api/watched-search-folders", {
      data: { name: `${name} ${project}` },
    });
    expect(response.ok()).toBeTruthy();
    folderIds.push(((await response.json()) as WatchedSearchFolder).id);
  }
  for (const query of ["first", "second"]) {
    const response = await page.request.post("/api/watched-searches", {
      data: {
        source: "hitomi",
        query: `artist:optimistic-${query}-${project}`,
      },
    });
    expect(response.ok()).toBeTruthy();
    watchIds.push(((await response.json()) as WatchedSearch).id);
  }
  await page.goto("/downloader?tab=watched");
  await page.getByRole("button", { name: /^Manage watches/ }).click();
  for (const id of watchIds)
    await expect(
      page.locator(`[data-watched-search-id="${id}"]`)
    ).toBeVisible();
});

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
  for (const id of watchIds) {
    const response = await page.request.get(`/api/watched-searches/${id}`);
    if (!response.ok()) continue;
    const watch = (await response.json()) as WatchedSearch;
    await page.request.delete(`/api/watched-searches/${id}`, {
      data: { expectedRevision: watch.revision },
    });
  }
  for (const folder of await folderList(page))
    if (folderIds.includes(folder.id) || folder.name.includes("Optimistic"))
      await page.request.delete(`/api/watched-search-folders/${folder.id}`, {
        data: { expectedRevision: folder.revision },
      });
});

test("pausing and resuming a watch shows at once and leaves other watches usable", async ({
  page,
}) => {
  const [first, second] = watchIds.map((id) =>
    page.locator(`[data-watched-search-id="${id}"]`)
  );
  const reads = countListingReads(page);
  const held = await holdRequests(
    page,
    (method, pathname) =>
      method === "PATCH" && pathname === `/api/watched-searches/${watchIds[0]}`
  );
  await first.getByRole("button", { name: /^Pause watch/ }).click();
  await held.started();
  // Paused before the server answers.
  await expect(
    first.getByRole("button", { name: /^Resume watch/ })
  ).toHaveAttribute("aria-pressed", "true");
  await expect(first).toContainText("Paused");
  await expect(first).toContainText("Not checked while paused");
  // Another watch can be paused while the first request is in flight.
  const otherPause = second.getByRole("button", { name: /^Pause watch/ });
  await expect(otherPause).toBeEnabled();
  await otherPause.click();
  await expect(
    second.getByRole("button", { name: /^Resume watch/ })
  ).toHaveAttribute("aria-pressed", "true");
  await held.release();
  await expect
    .poll(async () => (await watchById(page, watchIds[0])).pausedAt)
    .not.toBeNull();
  await expect
    .poll(async () => (await watchById(page, watchIds[1])).pausedAt)
    .not.toBeNull();
  // The saved watch is written into the cache: a resume right away uses its new revision.
  await first.getByRole("button", { name: /^Resume watch/ }).click();
  await expect(
    first.getByRole("button", { name: /^Pause watch/ })
  ).toHaveAttribute("aria-pressed", "false");
  await expect
    .poll(async () => (await watchById(page, watchIds[0])).pausedAt)
    .toBeNull();
  await expect(first.getByRole("alert")).toHaveCount(0);
  expect(reads).toEqual([]);
});

test("moving a watch regroups it at once and the Following filters follow without a refetch", async ({
  page,
  isMobile,
}, testInfo) => {
  test.skip(isMobile, "Touch users move watches through the editor.");
  const folder = (id: number | string) =>
    page.locator(`[data-watch-folder-id="${id}"]`);
  const row = (id: number) => page.locator(`[data-watched-search-id="${id}"]`);
  const manage = page.locator(".sheet-content");
  // Following shows folder A's finds while the watch moves into it.
  await manage
    .getByRole("button", { name: "Close dialog", exact: true })
    .click();
  await page
    .getByLabel("Filter discoveries by folder", { exact: true })
    .selectOption(String(folderIds[0]));
  const watchFilter = page.getByLabel("Filter discoveries by watch", {
    exact: true,
  });
  const watchLabel = `artist:optimistic-first-${testInfo.project.name}`;
  await expect(watchFilter.locator("option")).toHaveText(["All watches"]);
  await page.getByRole("button", { name: /^Manage watches/ }).click();

  const reads = countListingReads(page);
  const held = await holdRequests(
    page,
    (method, pathname) =>
      method === "PATCH" && pathname === `/api/watched-searches/${watchIds[0]}`
  );
  await dragWatch(
    page,
    row(watchIds[0]).getByRole("button", { name: /^Move watch/ }),
    folder(folderIds[0])
  );
  await held.started();
  await expect(
    folder(folderIds[0]).locator(`[data-watched-search-id="${watchIds[0]}"]`)
  ).toBeVisible();
  await expect(
    folder("unfiled").locator(`[data-watched-search-id="${watchIds[0]}"]`)
  ).toHaveCount(0);
  // The other watch can still be dragged while the first move saves.
  await expect(
    row(watchIds[1]).getByRole("button", { name: /^Move watch/ })
  ).toBeEnabled();
  // Hold the feed too: the watch filter must come from the cache.
  const feed = await holdRequests(
    page,
    (method, pathname) =>
      method === "GET" && pathname === "/api/watched-searches/feed"
  );
  await held.release();
  await expect
    .poll(async () => (await watchById(page, watchIds[0])).folderId)
    .toBe(folderIds[0]);
  await manage
    .getByRole("button", { name: "Close dialog", exact: true })
    .click();
  await expect(watchFilter.locator("option")).toHaveText([
    "All watches",
    `Hitomi.la · ${watchLabel}`,
  ]);
  await feed.release();
  expect(reads).toEqual([]);
});

test("creating, renaming, reordering and deleting folders shows at once", async ({
  page,
}, testInfo) => {
  const project = testInfo.project.name;
  const [nameA, nameB] = [`Optimistic A ${project}`, `Optimistic B ${project}`];
  const list = page.getByRole("list", { name: "Watch folders", exact: true });
  const ours = () =>
    list
      .locator("h4")
      .filter({ hasText: /Optimistic|Fresh/ })
      .allTextContents();
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  const reads = countListingReads(page);

  // Create: the folder shows while its request is held.
  let held = await holdRequests(page, folderWrites);
  await button("New folder").click();
  const form = page.getByRole("form", { name: "Add a watch folder" });
  await form
    .getByLabel("New folder name", { exact: true })
    .fill(`Fresh ${project}`);
  await form.getByRole("button", { name: "Create", exact: true }).click();
  await held.started();
  await expect(form).toHaveCount(0);
  await expect.poll(ours).toEqual([nameA, nameB, `Fresh ${project}`]);
  // Other folders stay usable meanwhile.
  await expect(button(`Rename folder ${nameA}`)).toBeEnabled();
  await held.release();
  await page.unrouteAll({ behavior: "wait" });
  await expect
    .poll(async () => (await folderList(page)).map((folder) => folder.name))
    .toContain(`Fresh ${project}`);
  const fresh = (await folderList(page)).find(
    (folder) => folder.name === `Fresh ${project}`
  )!;
  folderIds.push(fresh.id);
  await expect(button(`Rename folder Fresh ${project}`)).toBeEnabled();

  // Rename.
  held = await holdRequests(page, folderWrites);
  await button(`Rename folder ${nameB}`).click();
  const rename = page.getByRole("form", { name: `Rename folder ${nameB}` });
  await rename
    .getByLabel("Folder name", { exact: true })
    .fill(`Optimistic Renamed ${project}`);
  await rename
    .getByRole("button", { name: "Save folder", exact: true })
    .click();
  await held.started();
  await expect(rename).toHaveCount(0);
  await expect
    .poll(ours)
    .toEqual([nameA, `Optimistic Renamed ${project}`, `Fresh ${project}`]);

  // Folders the rename does not touch stay usable while it saves.
  await expect(button(`Rename folder ${nameA}`)).toBeEnabled();
  await held.release();
  await page.unrouteAll({ behavior: "wait" });

  // Reorder.
  held = await holdRequests(page, folderWrites);
  await button(`Move folder Fresh ${project} up`).click();
  await held.started();
  await expect
    .poll(ours)
    .toEqual([nameA, `Fresh ${project}`, `Optimistic Renamed ${project}`]);
  await held.release();
  await page.unrouteAll({ behavior: "wait" });
  await expect
    .poll(async () =>
      (await folderList(page))
        .filter((folder) => folderIds.includes(folder.id))
        .map((folder) => folder.name)
    )
    .toEqual([nameA, `Fresh ${project}`, `Optimistic Renamed ${project}`]);

  // Saved revisions are cached: the reordered folders can be edited again.
  await button(`Move folder Optimistic Renamed ${project} up`).click();
  await expect
    .poll(ours)
    .toEqual([nameA, `Optimistic Renamed ${project}`, `Fresh ${project}`]);
  await expect
    .poll(async () =>
      (await folderList(page))
        .filter((folder) => folderIds.includes(folder.id))
        .map((folder) => folder.name)
    )
    .toEqual([nameA, `Optimistic Renamed ${project}`, `Fresh ${project}`]);

  // Delete: the folder goes and its watch moves to Unfiled at once.
  const moved = await watchById(page, watchIds[0]);
  expect(
    (
      await page.request.patch(`/api/watched-searches/${watchIds[0]}`, {
        data: { expectedRevision: moved.revision, folderId: folderIds[0] },
      })
    ).ok()
  ).toBeTruthy();
  await page.reload();
  await page.getByRole("button", { name: /^Manage watches/ }).click();
  const folderA = page.locator(`[data-watch-folder-id="${folderIds[0]}"]`);
  await expect(
    folderA.locator(`[data-watched-search-id="${watchIds[0]}"]`)
  ).toBeVisible();
  reads.length = 0;
  held = await holdRequests(page, folderWrites);
  await button(`Delete folder ${nameA}`).click();
  const dialog = page
    .getByRole("dialog")
    .filter({ hasText: "Delete watch folder?" });
  await dialog
    .getByRole("button", { name: "Delete folder", exact: true })
    .click();
  await held.started();
  await expect(dialog).toHaveCount(0);
  await expect(folderA).toHaveCount(0);
  await expect(
    page
      .locator('[data-watch-folder-id="unfiled"]')
      .locator(`[data-watched-search-id="${watchIds[0]}"]`)
  ).toBeVisible();
  await held.release();
  await expect
    .poll(async () => (await watchById(page, watchIds[0])).folderId)
    .toBeNull();
  // The watch's bumped revision is cached: it can be paused straight away.
  await page
    .locator(`[data-watched-search-id="${watchIds[0]}"]`)
    .getByRole("button", { name: /^Pause watch/ })
    .click();
  await expect
    .poll(async () => (await watchById(page, watchIds[0])).pausedAt)
    .not.toBeNull();
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(reads).toEqual([]);
});

test("a failed edit rolls back to the saved state and says why", async ({
  page,
  isMobile,
}, testInfo) => {
  const project = testInfo.project.name;
  const nameA = `Optimistic A ${project}`;
  const row = page.locator(`[data-watched-search-id="${watchIds[0]}"]`);
  const folderA = page.locator(`[data-watch-folder-id="${folderIds[0]}"]`);
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });

  // Pause.
  let held = await holdRequests(
    page,
    (method, pathname) => method !== "GET" && pathname.includes("/api/")
  );
  await row.getByRole("button", { name: /^Pause watch/ }).click();
  await held.started();
  await expect(row).toContainText("Paused");
  await held.fail(500, "Pause unavailable");
  await expect(row.getByRole("alert")).toContainText("Pause unavailable");
  await expect(
    row.getByRole("button", { name: /^Pause watch/ })
  ).toHaveAttribute("aria-pressed", "false");
  await expect(row).not.toContainText("Paused");
  await page.unrouteAll({ behavior: "wait" });

  // Move.
  if (!isMobile) {
    held = await holdRequests(
      page,
      (method, pathname) => method !== "GET" && pathname.includes("/api/")
    );
    await dragWatch(
      page,
      row.getByRole("button", { name: /^Move watch/ }),
      folderA
    );
    await held.started();
    await expect(
      folderA.locator(`[data-watched-search-id="${watchIds[0]}"]`)
    ).toBeVisible();
    await held.fail(500, "Move unavailable");
    await expect(row.getByRole("alert")).toContainText("Move unavailable");
    await expect(
      page
        .locator('[data-watch-folder-id="unfiled"]')
        .locator(`[data-watched-search-id="${watchIds[0]}"]`)
    ).toBeVisible();
    await page.unrouteAll({ behavior: "wait" });
  }

  // Rename: the draft comes back for another try.
  held = await holdRequests(
    page,
    (method, pathname) => method !== "GET" && pathname.includes("/api/")
  );
  await button(`Rename folder ${nameA}`).click();
  const rename = page.getByRole("form", { name: `Rename folder ${nameA}` });
  await rename
    .getByLabel("Folder name", { exact: true })
    .fill(`Optimistic Lost ${project}`);
  await rename
    .getByRole("button", { name: "Save folder", exact: true })
    .click();
  await held.started();
  await expect(rename).toHaveCount(0);
  await expect(folderA.locator("h4")).toHaveText(`Optimistic Lost ${project}`);
  await held.fail(500, "Rename unavailable");
  await expect(
    page.getByRole("alert").filter({ hasText: "Rename unavailable" })
  ).toBeVisible();
  await expect(rename.getByLabel("Folder name", { exact: true })).toHaveValue(
    `Optimistic Lost ${project}`
  );
  await rename
    .getByRole("button", { name: "Cancel rename", exact: true })
    .click();
  await expect(folderA.locator("h4")).toHaveText(nameA);
  await page.unrouteAll({ behavior: "wait" });

  // Delete: the folder and its watch come back.
  const watch = await watchById(page, watchIds[1]);
  expect(
    (
      await page.request.patch(`/api/watched-searches/${watchIds[1]}`, {
        data: { expectedRevision: watch.revision, folderId: folderIds[0] },
      })
    ).ok()
  ).toBeTruthy();
  await page.reload();
  await page.getByRole("button", { name: /^Manage watches/ }).click();
  await expect(
    folderA.locator(`[data-watched-search-id="${watchIds[1]}"]`)
  ).toBeVisible();
  held = await holdRequests(
    page,
    (method, pathname) => method !== "GET" && pathname.includes("/api/")
  );
  await button(`Delete folder ${nameA}`).click();
  await page
    .getByRole("dialog")
    .filter({ hasText: "Delete watch folder?" })
    .getByRole("button", { name: "Delete folder", exact: true })
    .click();
  await held.started();
  await expect(folderA).toHaveCount(0);
  await held.fail(500, "Delete unavailable");
  await expect(
    page.getByRole("alert").filter({ hasText: "Delete unavailable" })
  ).toBeVisible();
  await expect(
    folderA.locator(`[data-watched-search-id="${watchIds[1]}"]`)
  ).toBeVisible();
  expect((await watchById(page, watchIds[1])).folderId).toBe(folderIds[0]);
});
