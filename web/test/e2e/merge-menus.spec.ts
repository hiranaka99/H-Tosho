import fs from "node:fs";
import path from "node:path";
import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { downloadTask, jobFixture } from "./fixtures";

const gallery = {
  source: "hitomi",
  galleryId: "menu-sample",
  title: "Garden Stories 02",
  artists: ["Sample Artist"],
  tags: [],
  pageCount: 24,
};

async function selectGardenGallery(page: Page) {
  await page
    .getByRole("button", { name: "Select galleries", exact: true })
    .click();
  await page
    .getByRole("button", { name: `Select ${gallery.title}`, exact: true })
    .click();
}

async function capture(page: Page, testInfo: TestInfo, menu: string) {
  const directory = path.resolve(".impeccable/review");
  fs.mkdirSync(directory, { recursive: true });
  await page.locator("main").evaluate((element) => {
    element.scrollTop = 0;
  });
  for (const theme of ["light", "dark"]) {
    await page.evaluate(
      (value) =>
        document.documentElement.classList.toggle("dark", value === "dark"),
      theme
    );
    await page.screenshot({
      path: path.join(
        directory,
        `${menu}-${testInfo.project.name}-${theme}.png`
      ),
      fullPage: true,
      animations: "disabled",
    });
  }
}

test.beforeEach(async ({ page }) => {
  await page.route("**/api/kavita/status", (route) =>
    route.fulfill({ json: { configured: true, hasApiKey: true } })
  );
  await page.route("**/api/kavita/libraries", (route) =>
    route.fulfill({ json: [{ id: 7, name: "Collection", seriesCount: 2 }] })
  );
  await page.route("**/api/kavita/libraries/7/series", (route) =>
    route.fulfill({
      json: [
        {
          id: 50,
          name: "Garden Stories 01",
          status: "unmatched",
          artists: ["Sample Artist"],
          bookCount: 1,
        },
        {
          id: 51,
          name: "Seasonal Stories",
          status: "unmatched",
          artists: ["Sample Artist"],
          bookCount: 1,
        },
      ],
    })
  );
  await page.route("**/api/settings/downloader", async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      json: {
        ...(await response.json()),
        downloadDirectory: "/library/downloads",
        format: "cbz",
      },
    });
  });
  await page.route("**/api/cbz/roots", (route) =>
    route.fulfill({ json: { roots: ["/library/downloads"] } })
  );
  await page.route("**/api/cbz/series/*", (route) => {
    const id = Number(route.request().url().split("/").pop());
    const file = `/library/${id}/Chapter ${id === 50 ? "01" : "02"}.cbz`;
    return route.fulfill({
      json: {
        seriesId: id,
        name: `Series ${id}`,
        dir: `/library/${id}`,
        reason: null,
        files: [file],
        chapterNumbers: { [file]: id === 50 ? "1" : "2" },
      },
    });
  });
  await page.route("**/api/doujin/search", (route) =>
    route.fulfill({ json: { items: [gallery], total: 1 } })
  );
  await page.route("**/api/downloads/library-matches", (route) =>
    route.fulfill({ json: { reports: [], warnings: [] } })
  );
  await page.route("**/api/downloads/gallery-files?**", (route) =>
    route.fulfill({ json: { files: [] } })
  );
  await page.route("**/api/downloads/duplicates", (route) =>
    route.fulfill({ json: { reports: [], warnings: [] } })
  );
  await page.route("**/api/merge-protection/preview", (route) =>
    route.fulfill({
      json: {
        series: [],
        inheritedFields: [],
        unassociatedArchives: 0,
        canQueue: true,
        warnings: [],
      },
    })
  );
  await page.route("**/api/recommendations", (route) =>
    route.fulfill({
      json: {
        date: "2026-10-29",
        generatedAt: "2026-10-29T10:00:00Z",
        mode: "popular",
        profile: { artists: [], tags: [], series: [], language: null },
        items: [{ ...gallery, reasons: [] }],
        ownedKeys: [],
        dismissedKeys: [],
        repeatedCount: 0,
        degradedReason: null,
      },
    })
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

async function openComicInfoFromHome(page: Page) {
  await page.route("**/api/cbz/comicinfo?**", (route) =>
    route.fulfill({
      json: {
        path: "/library/50/Chapter 01.cbz",
        hasEntry: false,
        fields: {},
        order: [],
        raw: null,
      },
    })
  );
  const menu = page.getByRole("button", { name: "Open navigation" });
  if (await menu.isVisible()) await menu.click();
  await page.getByRole("link", { name: "Libraries", exact: true }).click();
  await page
    .getByRole("button", { name: "Actions for Garden Stories 01" })
    .click();
  await page.getByRole("menuitem", { name: "Edit ComicInfo.xml" }).click();
  const editor = page.getByRole("dialog", { name: "Edit ComicInfo" });
  const title = editor.getByRole("textbox", { name: /^Title/ });
  const prompt = page.getByRole("dialog", { name: "Discard unsaved changes?" });
  return { editor, title, prompt };
}

test("Back asks before discarding ComicInfo edits and resumes the same navigation", async ({
  page,
}) => {
  const { editor, title, prompt } = await openComicInfoFromHome(page);
  await title.fill("Garden draft");

  await page.goBack();
  await expect(prompt).toBeVisible();
  await expect(page).toHaveURL(/\/libraries\/7$/);
  await prompt.getByRole("button", { name: "Keep editing" }).click();
  await expect(title).toHaveValue("Garden draft");

  await page.goBack();
  await prompt.getByRole("button", { name: "Discard changes" }).click();
  await expect(page).toHaveURL("/");
  await expect(
    page.getByRole("heading", { name: "Home", exact: true })
  ).toBeVisible();
  await expect(editor).toBeHidden();
});

test("ComicInfo guards app links and lets Back through once edits are reverted", async ({
  page,
}) => {
  const { title, prompt } = await openComicInfoFromHome(page);
  await title.fill("Garden draft");
  // The modal covers the sidebar. Activate its link without a pointer.
  await page.locator('nav a[href="/jobs"]').dispatchEvent("click");
  await expect(prompt).toBeVisible();
  await expect(page).toHaveURL(/\/libraries\/7$/);
  await page.keyboard.press("Escape");
  await expect(title).toHaveValue("Garden draft");
  await title.clear();
  await page.goBack();
  await expect(page).toHaveURL("/");
  await expect(prompt).toBeHidden();
});

test("Back continues once the last ComicInfo draft is queued for saving", async ({
  page,
}) => {
  const { editor, title, prompt } = await openComicInfoFromHome(page);
  const save = Promise.withResolvers<void>();
  await page.route("**/api/jobs", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    await save.promise;
    await route.fulfill({ json: { id: 9903 } });
  });
  await title.fill("Garden draft");
  await editor.getByRole("button", { name: "Queue save" }).click();
  await expect(editor.getByRole("button", { name: /Queueing/ })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/\/libraries\/7$/);
  save.resolve();
  await expect(page).toHaveURL("/");
  await expect(prompt).toBeHidden();
});

test("reopening ComicInfo after a save Task settles shows the updated chapter", async ({
  page,
}) => {
  await page.clock.install();
  const file = "/library/50/Chapter 01.cbz";
  let number = "1";
  let status: "running" | "completed" | undefined;
  await page.route("**/api/cbz/series/50", (route) =>
    route.fulfill({
      json: {
        seriesId: 50,
        name: "Garden Stories 01",
        dir: "/library/50",
        reason: null,
        files: [file],
        chapterNumbers: { [file]: number },
      },
    })
  );
  await page.route("**/api/cbz/comicinfo?**", (route) =>
    route.fulfill({
      json: {
        path: file,
        hasEntry: true,
        fields: { Number: number },
        order: ["Number"],
        raw: `<ComicInfo><Number>${number}</Number></ComicInfo>`,
      },
    })
  );
  await page.route("**/api/jobs", (route) => {
    if (route.request().method() === "POST") {
      status = "running";
      return route.fulfill({ json: { id: 9901 } });
    }
    return route.fulfill({
      json: status
        ? [
            jobFixture({
              id: 9901,
              type: "edit-comicinfo",
              status,
              payload: { path: file, seriesId: 50, fields: { Number: "4.5" } },
            }),
          ]
        : [],
    });
  });

  await page.goto("/libraries/7");
  const editor = page.getByRole("dialog", { name: "Edit ComicInfo" });
  const openEditor = async () => {
    await page
      .getByRole("button", { name: "Actions for Garden Stories 01" })
      .click();
    await page.getByRole("menuitem", { name: "Edit ComicInfo.xml" }).click();
  };
  await openEditor();
  const chapter = editor.getByLabel("Chapter number", { exact: true });
  await expect(chapter).toHaveValue("1");
  await chapter.fill("4.5");
  await editor.getByRole("button", { name: "Queue save" }).click();
  await expect(
    editor.getByText("Save queued as job #9901.", { exact: false })
  ).toBeVisible();
  await editor
    .getByRole("button", { name: "Close", exact: true })
    .filter({ hasText: "Close" })
    .click();

  const activity = page.getByLabel("Library activity", { exact: true });
  await expect(activity).toContainText("In progress");
  number = "4.5";
  status = "completed";
  await page.clock.fastForward(2_500);
  await expect(activity).toBeHidden();

  await openEditor();
  await expect(chapter).toHaveValue("4.5");
  await editor.getByRole("button", { name: "Change archive" }).click();
  await expect(
    editor.getByRole("button", { name: `Open ${file}` })
  ).toContainText("4.5");
});

test("ComicInfo auto-selects from the refreshed archive listing", async ({
  page,
}) => {
  const now = new Date("2026-10-29T10:00:00Z").getTime();
  await page.clock.setFixedTime(now);
  const oldFile = "/library/50/Old.cbz";
  const newFile = "/library/50/New.cbz";
  let file = oldFile;
  const refresh = Promise.withResolvers<void>();
  await page.route("**/api/cbz/series/50", async (route) => {
    if (file === newFile) await refresh.promise;
    return route.fulfill({
      json: {
        seriesId: 50,
        name: "Garden Stories 01",
        dir: "/library/50",
        reason: null,
        files: [file],
        chapterNumbers: {},
      },
    });
  });
  await page.route("**/api/series/50/field-locks", (route) =>
    route.fulfill({ json: { lockedFields: ["title"], revision: 1 } })
  );
  const opened: string[] = [];
  await page.route("**/api/cbz/comicinfo?**", (route) => {
    const archive =
      new URL(route.request().url()).searchParams.get("path") ?? "";
    opened.push(archive);
    const title = archive === oldFile ? "Old chapter" : "New chapter";
    return route.fulfill({
      json: {
        path: archive,
        hasEntry: true,
        fields: { Title: title },
        order: ["Title"],
        raw: `<ComicInfo><Title>${title}</Title></ComicInfo>`,
      },
    });
  });

  await page.goto("/libraries/7");
  const openEditor = async () => {
    await page
      .getByRole("button", { name: "Actions for Garden Stories 01" })
      .click();
    await page.getByRole("menuitem", { name: "Edit ComicInfo.xml" }).click();
  };
  const editor = page.getByRole("dialog", { name: "Edit ComicInfo" });
  const title = editor.getByRole("textbox", { name: /^Title/ });
  await openEditor();
  await expect(title).toHaveValue("Old chapter");
  await editor
    .getByRole("button", { name: "Close", exact: true })
    .filter({ hasText: "Close" })
    .click();
  await expect(editor).toHaveCount(0);

  await page.clock.setFixedTime(now + 31_000);
  file = newFile;
  try {
    const listing = page.waitForRequest("**/api/cbz/series/50");
    const policy = page.waitForResponse("**/api/series/50/field-locks");
    await openEditor();
    await listing;
    await policy;
    await expect(
      editor.getByRole("textbox", { name: "CBZ file path" })
    ).toHaveValue("", { timeout: 1_000 });
  } finally {
    refresh.resolve();
  }
  await expect(title).toHaveValue("New chapter");
  expect(opened).toEqual([oldFile, newFile]);
});

test("the ComicInfo picker preserves series drafts while browsing for an outside archive", async ({
  page,
}) => {
  const first = "/library/50/Archive Z.cbz";
  const second = "/library/50/Archive A.cbz";
  const root = "/library/downloads";
  const outside = "Outside.cbz";
  await page.route("**/api/cbz/series/50", (route) =>
    route.fulfill({
      json: {
        seriesId: 50,
        name: "Garden Stories 01",
        dir: "/library/50",
        reason: null,
        files: [second, first],
        chapterNumbers: { [second]: "10", [first]: "2" },
      },
    })
  );
  await page.route("**/api/series/50/field-locks", (route) =>
    route.fulfill({ json: { lockedFields: ["title"], revision: 1 } })
  );
  await page.route("**/api/cbz/browse?**", (route) =>
    route.fulfill({
      json: {
        path: root,
        parent: "/library",
        dirs: Array.from({ length: 205 }, (_, i) => `Folder ${i + 1}`),
        files: [outside],
      },
    })
  );
  await page.route("**/api/cbz/comicinfo?**", (route) => {
    const file = new URL(route.request().url()).searchParams.get("path");
    const title = file === first ? "Series archive" : "Outside archive";
    return route.fulfill({
      json: {
        path: file,
        hasEntry: true,
        fields: { Title: title },
        order: ["Title"],
        raw: `<ComicInfo><Title>${title}</Title></ComicInfo>`,
      },
    });
  });
  let submitted: unknown;
  await page.route("**/api/jobs", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    submitted = route.request().postDataJSON();
    return route.fulfill({ json: { id: 9902 } });
  });

  await page.goto("/libraries/7");
  await page
    .getByRole("button", { name: "Actions for Garden Stories 01" })
    .click();
  await page.getByRole("menuitem", { name: "Edit ComicInfo.xml" }).click();
  const editor = page.getByRole("dialog", { name: "Edit ComicInfo" });
  const archiveButtons = editor.getByRole("button", {
    name: /^Open \/library\/50/,
  });
  await expect(archiveButtons).toHaveCount(2);
  await expect(archiveButtons.first()).toHaveAccessibleName(`Open ${first}`);
  const firstArchive = editor.getByRole("button", { name: `Open ${first}` });
  await firstArchive.click();
  const protection = editor.getByRole("region", {
    name: "ComicInfo protection scope",
  });
  await expect(protection).toContainText("changes: title.");
  const title = editor.getByRole("textbox", { name: /^Title/ });
  await title.fill("Unsaved series draft");
  const changeArchive = editor.getByRole("button", { name: "Change archive" });
  await changeArchive.click();
  await expect(firstArchive).toContainText("unsaved");
  await editor.getByRole("button", { name: "Browse", exact: true }).click();
  await editor.getByRole("button", { name: root, exact: true }).click();
  const outsideArchive = editor.getByRole("button", {
    name: `Open file ${outside}`,
  });
  await expect(outsideArchive).toBeHidden();
  await editor.getByLabel("Filter this folder").fill("oUTSiDE");
  await outsideArchive.click();

  await expect(protection).toContainText(
    "Series protection is unavailable for this path"
  );
  await expect(title).toHaveValue("Outside archive");
  await title.fill("Edited outside archive");
  await editor.getByRole("button", { name: "Queue save" }).click();
  await expect
    .poll(() => submitted)
    .toEqual({
      type: "edit-comicinfo",
      path: `${root}/${outside}`,
      fields: { Title: "Edited outside archive" },
    });
  await changeArchive.click();
  await firstArchive.click();
  await expect(title).toHaveValue("Unsaved series draft");
});

test("library merge waits for every source before reviewing chapter edits", async ({
  page,
}) => {
  await page.route("**/api/kavita/libraries/7/series", (route) =>
    route.fulfill({
      json: [
        "Garden Stories 01",
        "Seasonal Stories",
        "Unavailable Stories",
      ].map((name, index) => ({
        id: 50 + index,
        name,
        status: "unmatched",
        bookCount: 1,
      })),
    })
  );
  const lastFiles = Promise.withResolvers<void>();
  await page.route("**/api/cbz/series/51", async (route) => {
    await lastFiles.promise;
    return route.fallback();
  });
  await page.goto("/libraries/7");
  await page
    .getByRole("button", { name: "Select to merge", exact: true })
    .click();
  for (const name of [
    "Garden Stories 01",
    "Seasonal Stories",
    "Unavailable Stories",
  ])
    await page
      .getByRole("button", { name: `Select ${name}`, exact: true })
      .click();

  const firstFiles = page.waitForResponse("**/api/cbz/series/50");
  await page.route("**/api/cbz/series/52", async (route) => {
    await (await firstFiles).finished();
    return route.fulfill({
      status: 503,
      json: { error: "Archive storage is unavailable" },
    });
  });
  const dialog = page.getByRole("dialog", {
    name: "Merge series",
    exact: true,
  });
  const warning = dialog.getByText(
    "Unavailable Stories: Archive storage is unavailable"
  );
  const chapterInputs = dialog.getByRole("textbox", {
    name: /^Chapter number for /,
  });
  try {
    await page
      .getByRole("region", { name: "Series selection", exact: true })
      .getByRole("button", { name: /^Merge/ })
      .click();
    await expect(warning).toBeVisible();
    await expect(dialog.getByText("Collecting files…")).toBeVisible();
    await expect(dialog.getByText(/^\d+ files?$/)).toHaveCount(0);
    await expect(chapterInputs).toHaveCount(0);
    await expect(
      dialog.getByRole("region", { name: "Merge protection review" })
    ).toHaveCount(0);
  } finally {
    lastFiles.resolve();
  }

  await expect(dialog.getByText("2 files", { exact: true })).toBeVisible();
  await expect(warning).toBeVisible();
  await expect(chapterInputs).toHaveCount(2);
  const firstChapter = dialog.getByLabel("Chapter number for Chapter 01.cbz");
  const secondChapter = dialog.getByLabel("Chapter number for Chapter 02.cbz");
  await expect(firstChapter).toHaveValue("1");
  await expect(secondChapter).toHaveValue("2");

  const approval = dialog.getByRole("checkbox", {
    name: "I reviewed current protection and lock inheritance.",
  });
  const queue = dialog.getByRole("button", {
    name: "Queue merge",
    exact: true,
  });
  await approval.check();
  await expect(queue).toBeEnabled();
  await dialog
    .getByLabel("Merged series name", { exact: true })
    .fill("Garden Stories 01 ");
  await expect(approval).toBeChecked();
  await secondChapter.fill("");
  await secondChapter.pressSequentially("12.5");
  await expect(secondChapter).toHaveValue("12.5");
  await expect(approval).not.toBeChecked();
  await expect(queue).toBeDisabled();

  let submission: Record<string, unknown> | undefined;
  await page.route("**/api/jobs", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    submission = route.request().postDataJSON();
    return route.fulfill({ json: { id: 9103 } });
  });
  await approval.check();
  await queue.click();
  await expect(dialog).toHaveCount(0);
  expect(submission).toMatchObject({
    type: "merge-series",
    sourceSeriesIds: [50, 51, 52],
    sourceFiles: ["/library/50/Chapter 01.cbz", "/library/51/Chapter 02.cbz"],
    chapters: {
      "/library/50/Chapter 01.cbz": "1",
      "/library/51/Chapter 02.cbz": "12.5",
    },
  });
});

test("library merge waits for invalidated sources and refreshes untouched chapter numbers", async ({
  page,
}) => {
  await page.clock.install();
  const first = "/library/50/Chapter 01.cbz";
  const second = "/library/51/Chapter 02.cbz";
  let task = jobFixture({
    id: 9903,
    type: "edit-comicinfo",
    status: "running",
    payload: { path: second, seriesId: 51 },
  });
  await page.route("**/api/jobs", (route) => route.fulfill({ json: [task] }));
  let firstNumber = "1";
  let secondNumber = "2";
  const refresh = Promise.withResolvers<void>();
  await page.route("**/api/cbz/series/50", (route) =>
    route.fulfill({
      json: {
        seriesId: 50,
        name: "Garden Stories 01",
        dir: "/library/50",
        reason: null,
        files: [first],
        chapterNumbers: { [first]: firstNumber },
      },
    })
  );
  await page.route("**/api/cbz/series/51", async (route) => {
    if (secondNumber === "3") await refresh.promise;
    return route.fulfill({
      json: {
        seriesId: 51,
        name: "Seasonal Stories",
        dir: "/library/51",
        reason: null,
        files: [second],
        chapterNumbers: { [second]: secondNumber },
      },
    });
  });
  await page.goto("/libraries/7");
  await page
    .getByRole("button", { name: "Select to merge", exact: true })
    .click();
  for (const name of ["Garden Stories 01", "Seasonal Stories"])
    await page
      .getByRole("button", { name: `Select ${name}`, exact: true })
      .click();
  const open = page
    .getByRole("region", { name: "Series selection" })
    .getByRole("button", { name: /^Merge/ });
  const dialog = page.getByRole("dialog", {
    name: "Merge series",
    exact: true,
  });
  const firstChapter = dialog.getByLabel("Chapter number for Chapter 01.cbz");
  const secondChapter = dialog.getByLabel("Chapter number for Chapter 02.cbz");
  const approval = dialog.getByRole("checkbox", {
    name: "I reviewed current protection and lock inheritance.",
  });
  const queue = dialog.getByRole("button", {
    name: "Queue merge",
    exact: true,
  });

  await open.click();
  await expect(firstChapter).toHaveValue("1");
  await expect(secondChapter).toHaveValue("2");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  const activity = page.getByLabel("Library activity", { exact: true });
  await expect(activity).toContainText("In progress");
  secondNumber = "3";
  task = { ...task, status: "completed" };
  await page.clock.fastForward(2_500);
  await expect(activity).toBeHidden();

  try {
    const request = page.waitForRequest("**/api/cbz/series/51");
    await open.click();
    await request;
    await expect(dialog.getByText("Collecting files…")).toBeVisible({
      timeout: 1_000,
    });
    await expect(firstChapter).toHaveCount(0);
    await expect(queue).toBeDisabled();
  } finally {
    refresh.resolve();
  }
  await expect(secondChapter).toHaveValue("3");

  await firstChapter.fill("");
  await approval.check();
  await expect(queue).toBeEnabled();
  firstNumber = "4";
  secondNumber = "5";
  task = { ...task, id: 9904, payload: { path: second } };
  await page.clock.fastForward(15_000);

  await expect(secondChapter).toHaveValue("5");
  await expect(firstChapter).toHaveValue("");
  await expect(approval).not.toBeChecked();
  await expect(queue).toBeDisabled();
});

test("library merges apply the chosen name independently of a custom folder", async ({
  page,
}, testInfo) => {
  await page.goto("/libraries/7");
  await page
    .getByRole("button", { name: "Select to merge", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Select Garden Stories 01", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Select Seasonal Stories", exact: true })
    .click();
  await page
    .getByRole("region", { name: "Series selection", exact: true })
    .getByRole("button", { name: /^Merge/ })
    .click();
  const dialog = page.getByRole("dialog", {
    name: "Merge series",
    exact: true,
  });
  const name = dialog.getByLabel("Merged series name", { exact: true });
  const queue = dialog.getByRole("button", {
    name: "Queue merge",
    exact: true,
  });
  await expect(name).toHaveValue("Garden Stories 01");
  await name.fill(" ");
  await expect(queue).toBeDisabled();
  await expect(dialog.getByRole("alert")).toHaveText("Enter a series name.");
  await name.fill("Garden: Collected / Stories");
  await expect(
    dialog.getByLabel("Target folder", { exact: true })
  ).toHaveAttribute(
    "placeholder",
    "/library/downloads/Garden Collected Stories"
  );
  await dialog
    .getByLabel("Target folder", { exact: true })
    .fill("/library/Custom folder");
  await dialog
    .getByRole("checkbox", {
      name: "I reviewed current protection and lock inheritance.",
    })
    .check();
  await expect(queue).toBeEnabled();
  await capture(page, testInfo, "library-merge-name");
  expect(
    await dialog.evaluate(
      (element) => element.scrollWidth <= element.clientWidth
    )
  ).toBe(true);
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let submission: Record<string, unknown> | undefined;
  await page.route("**/api/jobs", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    submission = route.request().postDataJSON();
    await pending;
    return route.fulfill({ json: { id: 9100 } });
  });
  try {
    await queue.click();
    await expect(name).toBeDisabled();
    await expect(
      dialog.getByRole("button", { name: "Cancel", exact: true })
    ).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeVisible();
  } finally {
    finish();
  }
  await expect(dialog).toHaveCount(0);
  expect(submission).toMatchObject({
    type: "merge-series",
    seriesName: "Garden: Collected / Stories",
    targetDir: "/library/Custom folder",
    sourceFiles: ["/library/50/Chapter 01.cbz", "/library/51/Chapter 02.cbz"],
  });
});

test("the merge picker prefers an unsettled download over earlier completed or failed attempts", async ({
  page,
}) => {
  const { galleryId } = gallery;
  await page.route("**/api/downloads/events", (route) => route.abort());
  await page.route("**/api/downloads", (route) =>
    route.fulfill({
      json: [
        downloadTask({ id: 5, galleryId, source: "nhentai" }),
        downloadTask({ id: 4, galleryId, status: "failed" }),
        downloadTask({ id: 3, galleryId, status: "completed" }),
        downloadTask({ id: 2, galleryId, status: "paused" }),
        downloadTask({ id: 1, galleryId, status: "queued" }),
      ],
    })
  );
  await page.goto("/downloader?tab=search&q=garden");
  await selectGardenGallery(page);
  await page
    .getByRole("button", { name: "Add to existing series", exact: true })
    .filter({ visible: true })
    .click();
  const dialog = page.getByRole("dialog", { name: "Merge into series" });
  await expect(dialog.getByText("Paused · resume in Downloads")).toBeVisible();
});

test("closing the merge target picker aborts a pending shelf and reopening retries it", async ({
  page,
}) => {
  await page.goto("/downloader?tab=search&q=garden");
  await selectGardenGallery(page);
  const open = page
    .getByRole("button", { name: "Add to existing series", exact: true })
    .filter({ visible: true });
  const dialog = page.getByRole("dialog", { name: "Merge into series" });
  const shelf = "**/api/kavita/libraries/7/series";
  const gate = Promise.withResolvers<void>();
  await page.route(
    shelf,
    async (route) => {
      await gate.promise;
      await route.fallback();
    },
    { times: 1 }
  );
  try {
    const pending = page.waitForRequest(shelf);
    await open.click();
    const request = await pending;
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect.poll(() => request.failure()?.errorText).toContain("ABORTED");
  } finally {
    gate.resolve();
  }
  await open.click();
  await expect(
    dialog.getByRole("button", {
      name: "Select Garden Stories 01 as merge target",
    })
  ).toBeVisible();
});

test("the merge target picker reuses fresh shelves and refreshes stale ones", async ({
  page,
}) => {
  const now = new Date("2026-10-29T10:00:00Z").getTime();
  await page.clock.setFixedTime(now);
  let shelfRequests = 0;
  let targetName = "Garden Stories 01";
  await page.route("**/api/kavita/libraries/7/series", (route) => {
    shelfRequests++;
    return route.fulfill({
      json: [
        {
          id: 50,
          name: targetName,
          status: "unmatched",
          artists: gallery.artists,
          bookCount: 1,
        },
        {
          id: 51,
          name: "Seasonal Stories",
          status: "unmatched",
          artists: ["Ｓｅｃｏｎｄ_Artist"],
          bookCount: 1,
        },
      ],
    });
  });
  const navigate = async (name: string) => {
    const menu = page.getByRole("button", { name: "Open navigation" });
    if (await menu.isVisible()) await menu.click();
    await page
      .getByRole("navigation", { name: "Primary navigation" })
      .getByRole("link", { name, exact: true })
      .click();
  };
  await navigate("Libraries");
  await expect(
    page.getByText(targetName, { exact: true }).first()
  ).toBeVisible();
  expect(shelfRequests).toBe(1);
  await navigate("Discover");
  await page.getByRole("tab", { name: "For you", exact: true }).click();
  await selectGardenGallery(page);

  const openPicker = page
    .getByRole("button", { name: "Add to existing series", exact: true })
    .filter({ visible: true });
  const dialog = page.getByRole("dialog", {
    name: "Merge into series",
    exact: true,
  });
  await page.clock.setFixedTime(now + 60_000);
  await openPicker.click();
  await expect(
    dialog.getByRole("button", { name: `Select ${targetName} as merge target` })
  ).toBeVisible();
  expect(shelfRequests).toBe(1);
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toHaveCount(0);

  await openPicker.click();
  await dialog
    .getByLabel("Target series", { exact: true })
    .fill("second artist");
  await expect(
    dialog.getByRole("button", {
      name: "Select Seasonal Stories as merge target",
    })
  ).toBeVisible();
  expect(shelfRequests).toBe(1);
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toHaveCount(0);

  targetName = "Refreshed Garden Stories";
  await page.clock.setFixedTime(now + 301_000);
  await openPicker.click();
  await expect(
    dialog.getByRole("button", { name: `Select ${targetName} as merge target` })
  ).toBeVisible();
  expect(shelfRequests).toBe(2);
});

test("the first eight visible merge targets load covers eagerly", async ({
  page,
}) => {
  await page.route("**/api/kavita/libraries/7/series", (route) =>
    route.fulfill({
      json: Array.from({ length: 9 }, (_, index) => ({
        id: 50 + index,
        name: `Garden Target 0${index + 1}`,
        status: "unmatched",
        artists: gallery.artists,
        bookCount: 1,
        cover: `/__fixture/merge-target-cover/${index}.gif`,
      })),
    })
  );
  await page.route("**/__fixture/merge-target-cover/*.gif", (route) =>
    route.fulfill({
      contentType: "image/gif",
      body: Buffer.from(
        "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
        "base64"
      ),
    })
  );
  await page.goto("/downloader?tab=search&q=garden");
  await selectGardenGallery(page);
  await page
    .getByRole("button", { name: "Add to existing series", exact: true })
    .filter({ visible: true })
    .click();
  const grid = page.getByLabel("Choose a merge target", { exact: true });
  const covers = grid.locator("img");
  await expect(covers).toHaveCount(9);
  await expect(
    grid.locator('img[loading="eager"][fetchpriority="high"]')
  ).toHaveCount(8);
  await expect(covers.last()).toHaveAttribute("loading", "lazy");

  await page.getByLabel("Target series", { exact: true }).fill("target 09");
  await expect(grid.getByRole("button")).toHaveCount(1);
  await expect(
    grid.getByRole("button", {
      name: "Select Garden Target 09 as merge target",
    })
  ).toBeVisible();
  await expect(covers).toHaveAttribute("loading", "eager");
});

test("switching merge targets clears chapter conflicts and submits the current draft", async ({
  page,
}) => {
  await page.goto("/downloader?tab=search&q=garden");
  await selectGardenGallery(page);
  await page
    .getByRole("button", { name: "Add to existing series", exact: true })
    .filter({ visible: true })
    .click();
  const dialog = page.getByRole("dialog", {
    name: "Merge into series",
    exact: true,
  });
  const incoming = dialog.getByLabel(`Chapter number for ${gallery.title}`, {
    exact: true,
  });
  const queue = dialog.getByRole("button", {
    name: "Queue merge (1 gallery)",
    exact: true,
  });
  await dialog
    .getByRole("button", { name: "Select Garden Stories 01 as merge target" })
    .click();
  await expect(incoming).toHaveValue("2");
  await incoming.fill("01.0");
  await expect(incoming).toHaveAttribute("aria-invalid", "true");
  const existing = dialog.getByLabel("Chapter number for Chapter 01.cbz", {
    exact: true,
  });
  await expect(existing).toHaveAttribute("aria-invalid", "true");
  await expect(queue).toBeDisabled();
  await existing.fill("4");
  await expect(incoming).toHaveAttribute("aria-invalid", "false");
  await expect(incoming).toHaveValue("01.0");
  await existing.fill("1");
  await expect(incoming).toHaveAttribute("aria-invalid", "true");

  const secondTarget = dialog.getByRole("button", {
    name: "Select Seasonal Stories as merge target",
  });
  await secondTarget.click();
  await expect(secondTarget).toHaveAttribute("aria-pressed", "true");
  await expect(incoming).toHaveValue("3");
  await expect(incoming).toHaveAttribute("aria-invalid", "false");
  await dialog
    .getByLabel("Chapter number for Chapter 02.cbz", { exact: true })
    .fill("6");
  await expect(incoming).toHaveValue("7");

  let submission: Record<string, unknown> | undefined;
  await page.route("**/api/jobs", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    submission = route.request().postDataJSON();
    return route.fulfill({ json: { id: 9101 } });
  });
  await dialog
    .getByRole("checkbox", {
      name: "I reviewed current protection and lock inheritance.",
    })
    .check();
  await queue.click();
  await expect(dialog).toHaveCount(0);
  expect(submission).toMatchObject({
    type: "merge-series",
    seriesId: 51,
    existingChapters: { "/library/51/Chapter 02.cbz": "6" },
    downloads: [{ galleryId: gallery.galleryId, chapter: "7" }],
  });
});

for (const tab of ["search", "recommend"]) {
  async function selectGallery(page: Page) {
    await page.goto(
      tab === "search"
        ? "/downloader?tab=search&q=garden"
        : "/downloader?tab=recommend"
    );
    await selectGardenGallery(page);
  }

  test(`${tab} supports optional rename when adding to an existing series`, async ({
    page,
  }, testInfo) => {
    await selectGallery(page);
    if (tab === "recommend")
      await capture(page, testInfo, "recommended-merge-selection");
    await page
      .getByRole("button", { name: "Add to existing series", exact: true })
      .filter({ visible: true })
      .click();
    const dialog = page.getByRole("dialog", {
      name: "Merge into series",
      exact: true,
    });
    await dialog
      .getByRole("button", {
        name: "Select Garden Stories 01 as merge target",
        exact: true,
      })
      .click();
    await dialog
      .getByRole("switch", { name: "Rename series", exact: true })
      .click();
    await dialog
      .getByLabel("New series name", { exact: true })
      .fill("Garden Collection");
    let submission: Record<string, unknown> | undefined;
    await page.route("**/api/jobs", (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      submission = route.request().postDataJSON();
      return route.fulfill({ json: { id: 9101 } });
    });
    await dialog
      .getByRole("checkbox", {
        name: "I reviewed current protection and lock inheritance.",
      })
      .check();
    await dialog
      .getByRole("button", { name: "Queue merge (1 gallery)", exact: true })
      .click();
    await expect(dialog).toHaveCount(0);
    expect(submission).toMatchObject({
      type: "merge-series",
      seriesId: 50,
      seriesName: "Garden Collection",
      downloads: [{ galleryId: gallery.galleryId, chapter: "2" }],
    });
  });

  test(`${tab} can choose the name for a newly merged download`, async ({
    page,
  }, testInfo) => {
    await selectGallery(page);
    await page
      .getByRole("button", { name: "Merge into new series", exact: true })
      .filter({ visible: true })
      .click();
    const dialog = page.getByRole("dialog", {
      name: "Merged download",
      exact: true,
    });
    const name = dialog.getByLabel("Merged series name", { exact: true });
    await expect(name).toHaveValue(gallery.title);
    await name.fill("Garden Collection");
    if (tab === "search") await capture(page, testInfo, "new-merge-name");
    let submission: Record<string, unknown> | undefined;
    await page.route("**/api/downloads/merged", (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      submission = route.request().postDataJSON();
      return route.fulfill({
        json: {
          items: [
            {
              source: gallery.source,
              galleryId: gallery.galleryId,
              id: 9102,
              status: "queued",
            },
          ],
        },
      });
    });
    await dialog
      .getByRole("checkbox", {
        name: "I reviewed current protection and lock inheritance.",
      })
      .check();
    await dialog
      .getByRole("button", { name: "Download 1 gallery", exact: true })
      .click();
    await expect(dialog).toHaveCount(0);
    expect(submission).toMatchObject({
      mergeFolder: "Garden Collection",
      items: [{ galleryId: gallery.galleryId, chapter: 1 }],
    });
  });
}

test("three selected galleries are submitted as one merged batch with their chapter order", async ({
  page,
}) => {
  const galleries = [1, 2, 3].map((chapter) => ({
    ...gallery,
    galleryId: `batch-${chapter}`,
    title: `Garden Chapter ${chapter}`,
  }));
  await page.route("**/api/doujin/search", (route) =>
    route.fulfill({ json: { items: galleries, total: galleries.length } })
  );
  await page.goto("/downloader?tab=search&q=garden");
  await page
    .getByRole("button", { name: "Select galleries", exact: true })
    .click();
  for (const item of galleries)
    await page
      .getByRole("button", { name: `Select ${item.title}`, exact: true })
      .click();
  await page
    .getByRole("button", { name: "Merge into new series", exact: true })
    .filter({ visible: true })
    .click();
  const dialog = page.getByRole("dialog", {
    name: "Merged download",
    exact: true,
  });
  await dialog
    .getByLabel("Merged series name", { exact: true })
    .fill("Garden Collection");
  const submissions: Record<string, unknown>[] = [];
  await page.route("**/api/downloads/merged", (route) => {
    submissions.push(route.request().postDataJSON());
    return route.fulfill({
      json: {
        items: galleries.map((item, i) => ({
          source: item.source,
          galleryId: item.galleryId,
          id: 9200 + i,
        })),
      },
    });
  });
  await dialog
    .getByRole("checkbox", {
      name: "I reviewed current protection and lock inheritance.",
    })
    .check();
  await dialog
    .getByRole("button", { name: "Download 3 galleries", exact: true })
    .click();
  await expect(dialog).toHaveCount(0);
  expect(submissions).toEqual([
    {
      mergeFolder: "Garden Collection",
      items: galleries.map((item, i) => ({
        source: item.source,
        galleryId: item.galleryId,
        chapter: i + 1,
        allowDuplicate: false,
      })),
    },
  ]);
});

test("gallery details show searchable groups and circles", async ({
  page,
}, testInfo) => {
  const queries: string[] = [];
  await page.route("**/api/doujin/search", (route) => {
    queries.push(route.request().postDataJSON().query);
    return route.fulfill({ json: { items: [gallery], total: 1 } });
  });
  await page.route("**/api/doujin/gallery", (route) =>
    route.fulfill({
      json: {
        ...gallery,
        groups: ["shirukke no ooi zakuro"],
        previewPages: [],
      },
    })
  );
  await page.goto("/downloader?tab=search&q=garden");
  await page
    .getByRole("button", {
      name: `View details for ${gallery.title}`,
      exact: true,
    })
    .first()
    .click();
  const dialog = page.getByRole("dialog");
  await expect(
    dialog.getByText("Groups / circles", { exact: true })
  ).toBeVisible();
  const circle = dialog.getByRole("button", {
    name: "shirukke no ooi zakuro",
    exact: true,
  });
  await expect(circle).toBeVisible();
  await expect(circle).toHaveAttribute(
    "title",
    "Search Hitomi.la for “group:shirukke_no_ooi_zakuro”"
  );
  const directory = path.resolve(".impeccable/review");
  fs.mkdirSync(directory, { recursive: true });
  for (const theme of ["light", "dark"]) {
    await page.evaluate(
      (value) =>
        document.documentElement.classList.toggle("dark", value === "dark"),
      theme
    );
    await dialog.screenshot({
      path: path.join(
        directory,
        `gallery-circles-${testInfo.project.name}-${theme}.png`
      ),
      animations: "disabled",
    });
  }
  await circle.click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => queries).toContain("group:shirukke_no_ooi_zakuro");
});

test("a merged batch retry keeps successful entries and the remaining chapter number", async ({
  page,
}) => {
  const galleries = [1, 2, 3].map((chapter) => ({
    ...gallery,
    galleryId: `retry-${chapter}`,
    title: `Retry Chapter ${chapter}`,
  }));
  await page.route("**/api/doujin/search", (route) =>
    route.fulfill({ json: { items: galleries, total: galleries.length } })
  );
  await page.goto("/downloader?tab=search&q=garden");
  await page
    .getByRole("button", { name: "Select galleries", exact: true })
    .click();
  for (const item of galleries)
    await page
      .getByRole("button", { name: `Select ${item.title}`, exact: true })
      .click();
  await page
    .getByRole("button", { name: "Merge into new series", exact: true })
    .filter({ visible: true })
    .click();
  const dialog = page.getByRole("dialog", {
    name: "Merged download",
    exact: true,
  });
  const submissions: { items: { galleryId: string; chapter: number }[] }[] = [];
  await page.route("**/api/downloads/merged", (route) => {
    submissions.push(route.request().postDataJSON());
    const items =
      submissions.length === 1
        ? [
            { ...galleries[0], id: 9301 },
            { ...galleries[1], error: "already-downloaded" },
            { ...galleries[2], error: "Provider unavailable" },
          ]
        : [{ ...galleries[2], id: 9303 }];
    return route.fulfill({ json: { items } });
  });
  await dialog
    .getByRole("checkbox", {
      name: "I reviewed current protection and lock inheritance.",
    })
    .check();
  await dialog
    .getByRole("button", { name: "Download 3 galleries", exact: true })
    .click();
  await expect(dialog.getByRole("alert")).toContainText(
    "1 queued · 1 already owned or queued · 1 needs retry"
  );
  await dialog
    .getByRole("button", { name: "Retry remaining (1)", exact: true })
    .click();
  await expect(dialog).toHaveCount(0);
  expect(submissions).toHaveLength(2);
  expect(submissions[1].items).toEqual([
    {
      source: "hitomi",
      galleryId: "retry-3",
      chapter: 3,
      allowDuplicate: false,
    },
  ]);
});
