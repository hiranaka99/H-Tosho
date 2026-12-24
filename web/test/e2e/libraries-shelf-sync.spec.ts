import { expect, test, type Page, type Route } from "@playwright/test";
import type { SeriesRow } from "../../src/lib/api/libraries";
import { jobFixture, recommendationSet, seriesDetail } from "./fixtures";
import { pickLibrary, requestsSettled } from "./libraryPage";
import { loadedChunksMatching, saveData } from "./chunks";

/** Shelf actions update their cards at once instead of waiting for a refetch or a Settle. */

const MANGA = 7;
const OTHER = 8;

/** What the stand-in Kavita lists, per library, and how often each was asked. */
interface Shelves {
  rows: Record<number, SeriesRow[]>;
  requests: Record<number, number>;
  libraryListRequests: number;
  /** While set, a library's shelf request waits for it (a slow Kavita). */
  hold: Promise<void> | null;
}

async function mockShelves(page: Page, rows: Record<number, SeriesRow[]>) {
  const shelves: Shelves = {
    rows,
    requests: { [MANGA]: 0, [OTHER]: 0 },
    libraryListRequests: 0,
    hold: null,
  };
  await page.route("**/api/kavita/status", (route) =>
    route.fulfill({ json: { configured: true, version: "0.9.0" } })
  );
  await page.route("**/api/kavita/libraries", (route) => {
    shelves.libraryListRequests++;
    return route.fulfill({
      json: [
        { id: MANGA, name: "Manga", seriesCount: rows[MANGA].length },
        { id: OTHER, name: "Other", seriesCount: rows[OTHER]?.length ?? 0 },
      ],
    });
  });
  for (const id of [MANGA, OTHER])
    await page.route(`**/api/kavita/libraries/${id}/series`, async (route) => {
      shelves.requests[id]++;
      if (shelves.hold) await shelves.hold;
      await route.fulfill({ json: shelves.rows[id] ?? [] });
    });
  await page.route("**/api/series/needs-review", (route) =>
    route.fulfill({ json: [] })
  );
  return shelves;
}

const series = (
  id: number,
  name: string,
  overrides: Partial<SeriesRow> = {}
): SeriesRow => ({
  id,
  name,
  libraryId: MANGA,
  status: "unmatched",
  artists: [],
  tags: [],
  ...overrides,
});

const matched = (id: number, name: string) =>
  series(id, name, {
    status: "matched",
    providerId: "anilist",
    matchScore: 0.95,
    confirmed: true,
    artists: ["Matched Artist"],
  });

/** The Task list, served from what the test sets, counting each read. */
async function mockTasks(page: Page) {
  const tasks = { list: [] as ReturnType<typeof jobFixture>[], reads: 0 };
  await page.route("**/api/jobs", (route: Route) => {
    if (route.request().method() !== "GET") return route.fallback();
    tasks.reads++;
    return route.fulfill({ json: tasks.list });
  });
  return tasks;
}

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

/**
 * Records every text series `name`'s card shows from now on, so a status it
 * shows for a moment between two checks is not missed. Returns the reader.
 */
async function recordCardText(page: Page, name: string) {
  await page.evaluate((cardName) => {
    const seen: string[] = [];
    (window as unknown as { cardText: string[] }).cardText = seen;
    new MutationObserver(() => {
      for (const card of document.querySelectorAll(
        '[data-library-motion-id^="shelf:"]'
      ))
        if (card.textContent?.includes(cardName)) seen.push(card.textContent);
    }).observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
    });
  }, name);
  return () =>
    page.evaluate(() => (window as unknown as { cardText: string[] }).cardText);
}

const card = (page: Page, name: string) =>
  page
    .locator(`[data-library-motion-id^="shelf:"]`)
    .filter({ has: page.getByText(name, { exact: true }) });

async function cardMenu(page: Page, name: string, item: string) {
  await page.getByRole("button", { name: `Actions for ${name}` }).click();
  await page.getByRole("menuitem", { name: item }).click();
}

test.beforeEach(async ({ page }) => {
  await page.route("**/api/recommendations", (route) =>
    route.fulfill({ json: recommendationSet() })
  );
  for (const id of [MANGA, OTHER])
    await page.route(`**/api/libraries/${id}/override`, (route) =>
      route.request().method() === "GET"
        ? route.fulfill({
            json: { libraryId: id, priority: [], autoMatch: false },
          })
        : route.fallback()
    );
});

test("Delete files shows which folder it is resolving, then queues deletion from the confirmation", async ({
  page,
}) => {
  await mockShelves(page, {
    [MANGA]: [series(21, "Delete me"), series(22, "Keep me")],
  });
  const tasks = await mockTasks(page);
  const folder = "C:/Library/Manga/Delete me";
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  let files: string | null = null;
  await page.route(
    (url) => url.pathname === "/api/cbz/series/21/deletion",
    async (route) => {
      files = new URL(route.request().url()).searchParams.get("files");
      await held;
      await route.fulfill({
        json: {
          seriesId: 21,
          dir: folder,
          reason: null,
          files: [],
          count: 3,
          unlisted: 0,
          onlyFile: false,
          wholeFolder: true,
        },
      });
    }
  );
  await page.route("**/api/jobs", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    tasks.list = [
      jobFixture({
        id: 501,
        type: "delete-series",
        status: "running",
        payload: { seriesId: 21 },
        context: { series: [{ id: 21, name: "Delete me" }], libraryId: MANGA },
      }),
    ];
    return route.fulfill({ json: { id: 501 } });
  });
  await signIn(page);
  await page.goto(`/libraries/${MANGA}`);
  await expect(card(page, "Delete me")).toBeVisible();
  // Let the Task list settle into its idle (15 s) poll.
  await expect.poll(() => tasks.reads).toBeGreaterThan(0);

  const dialog = page.getByRole("dialog").or(page.getByRole("alertdialog"));
  const pending = card(page, "Delete me").getByRole("status");
  try {
    await cardMenu(page, "Delete me", "Delete files");
    await expect(pending).toHaveText("Resolving folder…");
    await expect(card(page, "Keep me")).not.toContainText("Resolving folder…");
    await page.getByRole("button", { name: "Actions for Keep me" }).click();
    await expect(
      page.getByRole("menuitem", { name: "Delete files" })
    ).toBeDisabled();
    await expect(dialog).toBeHidden();
  } finally {
    release();
  }
  await expect(dialog).toContainText(folder);
  await expect(dialog).toContainText(
    "deletes the folder containing “Delete me”, with its 3 files"
  );
  await expect(dialog).not.toContainText("other file");
  await expect(pending).toBeHidden();
  expect(files).toBe("false");

  const readsBefore = tasks.reads;
  await dialog.getByRole("button", { name: "Delete", exact: true }).click();
  await expect
    .poll(() => tasks.reads, { timeout: 3_000 })
    .toBeGreaterThan(readsBefore);
  await expect(page.getByLabel("Library activity")).toBeVisible({
    timeout: 3_000,
  });
});

test("Delete files says which files stay in a folder several series share", async ({
  page,
}) => {
  await mockShelves(page, { [MANGA]: [series(21, "Work A")] });
  await mockTasks(page);
  await page.route(
    (url) => url.pathname === "/api/cbz/series/21/deletion",
    (route) =>
      route.fulfill({
        json: {
          seriesId: 21,
          dir: "C:/Library/Manga/Artist",
          reason: null,
          files: [],
          count: 1,
          unlisted: 4,
          onlyFile: false,
          wholeFolder: false,
        },
      })
  );
  await signIn(page);
  await page.goto(`/libraries/${MANGA}`);
  await cardMenu(page, "Work A", "Delete files");
  const dialog = page.getByRole("dialog").or(page.getByRole("alertdialog"));
  await expect(dialog).toContainText(
    "deletes 1 file of “Work A” from this folder"
  );
  await expect(dialog).toContainText(
    "4 other files in this folder stay because Kavita does not list them under this series."
  );
});

test("Delete one file queues only the file picked in the dialog", async ({
  page,
}) => {
  await mockShelves(page, { [MANGA]: [series(21, "Trim me")] });
  await mockTasks(page);
  const folder = "C:/Library/Manga/Trim me";
  await page.route(
    (url) => url.pathname === "/api/cbz/series/21/deletion",
    (route) =>
      route.fulfill({
        json: {
          seriesId: 21,
          dir: folder,
          reason: null,
          files: Array.from({ length: 30 }, (_, i) => ({
            path: `${folder}/Chapter ${30 - i}.cbz`,
            name: `Chapter ${30 - i}.cbz`,
          })),
          count: 30,
          unlisted: 2,
          onlyFile: false,
          wholeFolder: false,
        },
      })
  );
  let posted: unknown = null;
  await page.route("**/api/jobs", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    posted = route.request().postDataJSON();
    return route.fulfill({ json: { id: 502 } });
  });
  await signIn(page);
  await page.goto(`/libraries/${MANGA}`);
  await cardMenu(page, "Trim me", "Delete one file");

  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("radio")).toHaveCount(30);
  await expect(dialog.getByRole("radio").nth(1)).toHaveAccessibleName(
    "Chapter 2.cbz"
  );
  await expect(dialog).toContainText("2 other .cbz files in this folder");
  const confirm = dialog.getByRole("button", { name: "Delete file" });
  await expect(confirm).toBeDisabled();
  // A phone on its side: the list scrolls and the buttons stay in reach.
  await page.setViewportSize({ width: 740, height: 360 });
  await expect(confirm).toBeInViewport({ ratio: 1 });
  await dialog.getByRole("radio", { name: "Chapter 10.cbz" }).check();
  await expect(confirm).toBeInViewport({ ratio: 1 });
  await confirm.click();
  await expect(dialog).toBeHidden();
  expect(posted).toEqual({
    type: "delete-archive",
    seriesId: 21,
    path: `${folder}/Chapter 10.cbz`,
  });
});

for (const { failure, response, title, detail } of [
  {
    failure: "the folder is unavailable",
    response: {
      json: {
        seriesId: 21,
        dir: null,
        reason: "The mapped folder is unavailable",
        files: [],
        count: 0,
        unlisted: 0,
        onlyFile: false,
        wholeFolder: false,
      },
    },
    title: "Cannot delete this series' files",
    detail: "The mapped folder is unavailable",
  },
  {
    failure: "the request fails",
    response: { status: 500, json: { error: "Could not reach Kavita" } },
    title: "Could not load the series files",
    detail: "Could not reach Kavita",
  },
]) {
  test(`Delete files clears pending and gives feedback when ${failure}`, async ({
    page,
  }) => {
    await mockShelves(page, { [MANGA]: [series(21, "Delete me")] });
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    await page.route(
      (url) => url.pathname === "/api/cbz/series/21/deletion",
      async (route) => {
        await held;
        await route.fulfill(response);
      }
    );
    await signIn(page);
    await page.goto(`/libraries/${MANGA}`);

    const pending = card(page, "Delete me").getByRole("status");
    try {
      await cardMenu(page, "Delete me", "Delete files");
      await expect(pending).toHaveText("Resolving folder…");
    } finally {
      release();
    }
    await expect(
      page.getByRole("alert").filter({ hasText: title })
    ).toContainText(detail);
    await expect(pending).toBeHidden();
    await expect(
      page.getByRole("dialog").or(page.getByRole("alertdialog"))
    ).toBeHidden();
    await page.getByRole("button", { name: "Actions for Delete me" }).click();
    await expect(
      page.getByRole("menuitem", { name: "Delete files" })
    ).toBeEnabled();
  });
}

/** Library tools' Auto-match switch, with the tools panel open. */
async function autoMatchSwitch(page: Page) {
  await page
    .getByRole("button", { name: "Library tools", exact: true })
    .click();
  return page.getByRole("switch", { name: "Automatically match new series" });
}

test("Library tools saves the content type for just the selected library", async ({
  page,
}) => {
  await mockShelves(page, { [MANGA]: [series(31, "Any book")] });
  // Use the isolated server's real library settings, including across reloads.
  for (const id of [MANGA, OTHER])
    await page.unroute(`**/api/libraries/${id}/override`);
  await signIn(page);
  const contentType = page.getByRole("combobox", { name: "Content type" });
  const open = async (id: number) => {
    await page.goto(`/libraries/${id}`);
    await autoMatchSwitch(page);
    await expect(contentType).toBeEnabled();
  };
  const choose = async (label: string) => {
    const saved = page.waitForResponse(
      (response) =>
        response.url().endsWith(`/libraries/${MANGA}/override`) &&
        response.request().method() === "PUT"
    );
    await contentType.selectOption({ label });
    expect((await saved).ok()).toBe(true);
  };
  await open(MANGA);
  await expect(contentType).toHaveValue("automatic");
  await choose("Light novels");
  await open(OTHER);
  await expect(contentType).toHaveValue("automatic");
  await open(MANGA);
  await expect(contentType).toHaveValue("light-novel");
  await choose("Manga");
  await expect(contentType).toHaveValue("manga");
  await choose("Automatic");
  await expect(contentType).toHaveValue("automatic");
});

test("Libraries supports keyboard toggling without fetching dialog, focus or scroll lock code", async ({
  page,
}) => {
  await page.addInitScript(saveData);
  await mockShelves(page, { [MANGA]: [series(31, "Any book")] });
  await page.route(`**/api/libraries/${MANGA}/override`, (route) =>
    route.request().method() === "PUT"
      ? route.fulfill({ json: { ok: true } })
      : route.fallback()
  );
  await signIn(page);
  await page.goto("/libraries");
  const toggle = await autoMatchSwitch(page);
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await toggle.press("Space");
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await toggle.press("Enter");
  await expect(toggle).toHaveAttribute("aria-checked", "false");

  expect(
    await loadedChunksMatching(page, /Automatically match new series/)
  ).not.toEqual([]);
  expect(
    await loadedChunksMatching(
      page,
      /DialogOverlay|focusScope\.autoFocusOnMount|data-radix-focus-guard|data-scroll-locked/
    )
  ).toEqual([]);
});

test("Auto-match turns on at once, stays on while the server saves, and needs no second round-trip", async ({
  page,
}) => {
  await mockShelves(page, { [MANGA]: [series(31, "Any book")] });
  let release!: () => void;
  const saved = new Promise<void>((resolve) => (release = resolve));
  let reads = 0;
  let stored = false;
  await page.route(`**/api/libraries/${MANGA}/override`, async (route) => {
    if (route.request().method() === "PUT") {
      await saved;
      stored = route.request().postDataJSON().autoMatch;
      return route.fulfill({ json: { ok: true } });
    }
    reads++;
    // A refetch after saving would answer late: the switch must not wait for it.
    if (reads > 1) await new Promise((resolve) => setTimeout(resolve, 5_000));
    return route.fulfill({
      json: { libraryId: MANGA, priority: [], autoMatch: stored },
    });
  });
  await signIn(page);
  await page.goto(`/libraries/${MANGA}`);
  const toggle = await autoMatchSwitch(page);
  await expect(toggle).toHaveAttribute("aria-checked", "false");

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "true", {
    timeout: 500,
  });
  release();
  await expect.poll(() => stored).toBe(true);
  // Still on once saved, without waiting for the late refetch.
  await expect(toggle).toHaveAttribute("aria-checked", "true", {
    timeout: 1_000,
  });
  await expect(toggle).toBeEnabled({ timeout: 1_000 });
});

test("Auto-match turns back off with an error when the server refuses the change", async ({
  page,
}) => {
  await mockShelves(page, { [MANGA]: [series(31, "Any book")] });
  await page.route(`**/api/libraries/${MANGA}/override`, (route) =>
    route.request().method() === "PUT"
      ? route.fulfill({ status: 500, json: { error: "Settings are locked" } })
      : route.fallback()
  );
  await signIn(page);
  await page.goto(`/libraries/${MANGA}`);
  const toggle = await autoMatchSwitch(page);
  await toggle.click();
  await expect(
    page.getByRole("alert").filter({ hasText: "Could not update auto-match" })
  ).toContainText("Settings are locked");
  await expect(toggle).toHaveAttribute("aria-checked", "false");
});

test("a failed Auto-match save keeps a title language saved while Kavita was busy", async ({
  page,
}) => {
  await mockShelves(page, { [MANGA]: [series(31, "Any book")] });
  let release!: () => void;
  const pending = new Promise<void>((resolve) => (release = resolve));
  await page.route(`**/api/libraries/${MANGA}/override`, async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    if (route.request().postDataJSON().autoMatch) {
      await pending;
      return route.fulfill({ status: 502, json: { error: "Kavita offline" } });
    }
    return route.fulfill({ json: { ok: true } });
  });
  await signIn(page);
  await page.goto(`/libraries/${MANGA}`);
  const toggle = await autoMatchSwitch(page);
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  const language = page.getByLabel("Title language", { exact: true });
  const saved = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/libraries/${MANGA}/override`) &&
      response.request().method() === "PUT" &&
      response.ok()
  );
  await language.selectOption("keep");
  await saved;
  release();
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await expect(language).toHaveValue("keep");
});

const confirmButton = (page: Page, name: string) =>
  page
    .getByRole("alertdialog")
    .or(page.getByRole("dialog"))
    .getByRole("button", { name, exact: true });

/**
 * Opens Manga after visiting Other, so both shelves are cached, and makes
 * Kavita slow to answer from then on: a card that changes did so from the cache.
 */
async function openMangaWithSlowKavita(page: Page, shelves: Shelves) {
  await signIn(page);
  await page.goto(`/libraries/${OTHER}`);
  await expect(card(page, "Other book")).toBeVisible();
  await pickLibrary(page, "Manga");
  await expect(card(page, "Matched book")).toContainText("Matched");
  let release!: () => void;
  shelves.hold = new Promise<void>((resolve) => (release = resolve));
  return {
    requests: { ...shelves.requests },
    libraryListRequests: shelves.libraryListRequests,
    release: () => {
      shelves.hold = null;
      release();
    },
  };
}

/** Back on Other: its shelf was not made stale, so it is shown without asking Kavita again. */
async function expectOtherLibraryUntouched(
  page: Page,
  shelves: Shelves,
  before: { requests: Record<number, number>; libraryListRequests: number }
) {
  expect(shelves.libraryListRequests).toBe(before.libraryListRequests);
  await pickLibrary(page, "Other");
  await expect(card(page, "Other book")).toBeVisible();
  await requestsSettled(page);
  expect(shelves.requests[OTHER]).toBe(before.requests[OTHER]);
}

test("unmatching a series from its card shows it unmatched at once and refreshes only its library", async ({
  page,
}) => {
  const shelves = await mockShelves(page, {
    [MANGA]: [matched(41, "Matched book"), matched(42, "Kept book")],
    [OTHER]: [{ ...matched(51, "Other book"), libraryId: OTHER }],
  });
  await page.route("**/api/series/41/match", (route) =>
    route.fulfill({ json: { ok: true, removed: true } })
  );
  const before = await openMangaWithSlowKavita(page, shelves);

  await cardMenu(page, "Matched book", "Unmatch series");
  await confirmButton(page, "Unmatch").click();
  await expect(card(page, "Matched book")).toContainText("Unmatched", {
    timeout: 1_000,
  });
  await expect(card(page, "Matched book")).not.toContainText("Matched Artist");
  await expect(card(page, "Kept book")).toContainText("Matched");
  // Its own library is refreshed for what else the server changed.
  expect(shelves.requests[MANGA]).toBeGreaterThan(before.requests[MANGA]);

  shelves.rows[MANGA][0] = series(41, "Matched book");
  before.release();
  await expectOtherLibraryUntouched(page, shelves, before);
});

test("unmatching selected series shows each unmatched at once and refreshes only their library", async ({
  page,
}) => {
  const shelves = await mockShelves(page, {
    [MANGA]: [matched(41, "Matched book"), matched(42, "Second book")],
    [OTHER]: [{ ...matched(51, "Other book"), libraryId: OTHER }],
  });
  await page.route("**/api/series/*/match", (route) =>
    route.fulfill({ json: { ok: true, removed: true } })
  );
  const before = await openMangaWithSlowKavita(page, shelves);

  await page.getByRole("button", { name: "Select to merge" }).click();
  await page
    .getByRole("button", { name: "Select Matched book", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Select Second book", exact: true })
    .click();
  await page.getByRole("button", { name: /^Unmatch( selected)?$/ }).click();
  await confirmButton(page, "Unmatch").click();
  await expect(card(page, "Matched book")).toContainText("Unmatched", {
    timeout: 1_000,
  });
  await expect(card(page, "Second book")).toContainText("Unmatched");

  shelves.rows[MANGA] = [series(41, "Matched book"), series(42, "Second book")];
  before.release();
  await expectOtherLibraryUntouched(page, shelves, before);
});

test("applying a match from Identify shows the card Syncing at once, until its Task settles", async ({
  page,
}) => {
  // Time runs as usual, and can be moved on to the next poll.
  await page.clock.install();
  const shelves = await mockShelves(page, {
    [MANGA]: [series(61, "Apply me")],
  });
  const tasks = await mockTasks(page);
  const candidate = {
    providerId: "anilist",
    providerSeriesId: "9061",
    title: "The provider's title",
    type: "MANGA",
    year: 2021,
    score: 0.97,
  };
  await page.route("**/api/series/61", (route) =>
    route.fulfill({
      json: seriesDetail({
        series: { id: 61, libraryId: MANGA, name: "Apply me" },
        kavita: {
          summary: "Kavita's summary",
          pencillers: [],
          writers: [],
          genres: [],
          tags: [],
        },
      }),
    })
  );
  await page.route("**/api/series/61/identify", (route) =>
    route.fulfill({
      json: {
        candidates: [candidate],
        best: null,
        searchedProviders: ["anilist"],
        errors: {},
        matched: false,
      },
    })
  );
  await page.route("**/api/series/61/applied-cover", (route) =>
    route.fulfill({ json: { coverUrl: null, volumeCoverUrls: null } })
  );
  await page.route("**/api/series/61/candidates/*/*", (route) =>
    route.fulfill({
      json: {
        ...candidate,
        summary: "The provider's summary",
        genres: [],
        tags: [],
        artists: [],
        writers: [],
        titleOptions: [candidate.title],
        titleChoices: {
          options: [candidate.title],
          defaultTitle: candidate.title,
          editionLabel: null,
          notice: null,
          plainTitleChosen: false,
        },
      },
    })
  );
  await page.route("**/api/series/61/apply", (route) =>
    route.fulfill({ json: { id: 601 } })
  );
  await signIn(page);
  await page.goto(`/libraries/${MANGA}`);
  await page
    .getByRole("button", { name: "Identify Apply me", exact: true })
    .click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: /The provider's title/ }).click();
  await expect(
    dialog.getByText("The provider's summary", { exact: true })
  ).toBeVisible();
  const shelfRequests = shelves.requests[MANGA];
  await dialog.getByRole("button", { name: /^Apply/ }).click();

  await expect(dialog).toBeHidden();
  await expect(card(page, "Apply me")).toContainText("Syncing", {
    timeout: 1_000,
  });
  expect(shelves.requests[MANGA]).toBe(shelfRequests);

  // While the Task runs, the shelf's own poll does not undo it: Kavita knows nothing of the sync.
  const running = jobFixture({
    id: 601,
    type: "apply-series",
    status: "running",
    payload: { seriesId: 61 },
    context: { series: [{ id: 61, name: "Apply me" }], libraryId: MANGA },
  });
  tasks.list = [running];
  // The Task list's next poll sees the Task; the shelf then polls while it runs.
  await expect
    .poll(async () => {
      await page.clock.fastForward(5_000);
      return shelves.requests[MANGA];
    })
    .toBeGreaterThan(shelfRequests);
  await expect(card(page, "Apply me")).toContainText("Syncing");

  // Once it settles, the card stays Syncing until the refetch its Settle
  // started shows the outcome: the shelf polled mid-sync still says Unmatched.
  const seen = await recordCardText(page, "Apply me");
  let release!: () => void;
  shelves.hold = new Promise((resolve) => (release = resolve));
  const settleRequests = shelves.requests[MANGA];
  shelves.rows[MANGA] = [matched(61, "Apply me")];
  tasks.list = [{ ...running, status: "completed" }];
  await page.clock.fastForward(3_000);
  await expect
    .poll(() => shelves.requests[MANGA])
    .toBeGreaterThan(settleRequests);
  shelves.hold = null;
  release();
  await expect(card(page, "Apply me")).toContainText("Matched");
  await expect(card(page, "Apply me")).not.toContainText("Syncing");
  expect((await seen()).filter((text) => text.includes("Unmatched"))).toEqual(
    []
  );
});

for (const type of ["match-library", "scan-downloaded"] as const) {
  test(`settling ${type} refreshes its shelf and keeps the other library cached`, async ({
    page,
  }) => {
    const shelves = await mockShelves(page, {
      [MANGA]: [series(81, "Before")],
      [OTHER]: [series(82, "Unchanged", { libraryId: OTHER })],
    });
    const tasks = await mockTasks(page);
    await signIn(page);
    await page.clock.install();
    const running = jobFixture({
      id: 801,
      type,
      status: "running",
      payload: type === "match-library" ? { libraryId: MANGA } : {},
      context: { series: [], libraryId: MANGA },
    });
    tasks.list = [running];
    tasks.reads = 0;
    await page.goto(`/libraries/${OTHER}`);
    await expect(card(page, "Unchanged")).toBeVisible();
    await expect.poll(() => tasks.reads).toBeGreaterThan(0);
    await pickLibrary(page, "Manga");
    await expect(card(page, "Before")).toBeVisible();
    const listReads = shelves.libraryListRequests;
    const otherReads = shelves.requests[OTHER];
    shelves.rows[MANGA] = [matched(81, "After")];
    tasks.list = [{ ...running, status: "completed" }];
    await page.clock.fastForward(3000);
    await expect(card(page, "After")).toBeVisible();
    await pickLibrary(page, "Other");
    await expect(card(page, "Unchanged")).toBeVisible();
    await requestsSettled(page);
    expect(shelves.requests[OTHER]).toBe(otherReads);
    if (type === "match-library")
      expect(shelves.libraryListRequests).toBe(listReads);
  });
}

test("a running library sync shows the series it names Syncing", async ({
  page,
}) => {
  await mockShelves(page, {
    [MANGA]: [series(71, "Synced book"), series(72, "Left alone")],
  });
  const tasks = await mockTasks(page);
  tasks.list = [
    jobFixture({
      id: 701,
      type: "sync-series",
      status: "running",
      payload: { seriesIds: [71], libraryId: MANGA },
      context: { series: [{ id: 71, name: "Synced book" }], libraryId: MANGA },
    }),
  ];
  await signIn(page);
  await page.goto(`/libraries/${MANGA}`);

  await expect(card(page, "Synced book")).toContainText("Syncing");
  await expect(card(page, "Left alone")).toContainText("Unmatched");
});
