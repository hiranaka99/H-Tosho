import { expect, test, type Page } from "@playwright/test";
import { downloaderSettings, recommendationSet } from "./fixtures";

/** What the server's Better Edition Search fixture set up for this browser project. */
interface Fixture {
  libraryId: number;
  series: { id: number; name: string; ownedTitle: string; artist: string };
  quietSeries: { id: number; name: string };
  find: { source: string; galleryId: string; title: string; url: string };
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

/** Real archives, a Kavita stand-in and stand-in Doujin Provider answers, on the server. */
async function setUp(page: Page, project: string): Promise<Fixture> {
  const response = await page.request.post(
    `/api/__test/better-editions/${project}`
  );
  expect(response.ok()).toBeTruthy();
  return response.json();
}

/** The Libraries shelf comes from Kavita, which the browser tests do not run. */
async function mockShelf(page: Page, fixture: Fixture) {
  await page.route("**/api/kavita/status", (route) =>
    route.fulfill({ json: { configured: true, version: "0.9.0" } })
  );
  await page.route("**/api/kavita/libraries", (route) =>
    route.fulfill({
      json: [{ id: fixture.libraryId, name: "E2E Doujinshi", seriesCount: 1 }],
    })
  );
  await page.route(
    `**/api/kavita/libraries/${fixture.libraryId}/series`,
    (route) =>
      route.fulfill({
        json: [
          {
            id: fixture.series.id,
            name: fixture.series.name,
            libraryId: fixture.libraryId,
            status: "unmatched",
            artists: [fixture.series.artist],
            tags: [],
          },
        ],
      })
  );
  await page.route(`**/api/libraries/${fixture.libraryId}/override`, (route) =>
    route.fulfill({
      json: { libraryId: fixture.libraryId, priority: [], autoMatch: false },
    })
  );
}

async function taskStatus(page: Page, id: number): Promise<string> {
  return (await (await page.request.get(`/api/jobs/${id}`)).json()).job.status;
}

/** Choose Find better editions in the fixture series' ⋮ menu. */
async function findBetterEditions(page: Page, fixture: Fixture) {
  await page
    .getByRole("button", { name: `Actions for ${fixture.series.name}` })
    .click();
  await page.getByRole("menuitem", { name: "Find better editions" }).click();
}

test.beforeEach(async ({ page }) => {
  await page.route("**/api/recommendations", (route) =>
    route.fulfill({ json: recommendationSet() })
  );
  await page.route("**/api/settings/downloader", (route) =>
    route.fulfill({ json: downloaderSettings() })
  );
});

test.afterEach(async ({ page }, testInfo) => {
  const cleanup = await page.request.delete(
    `/api/__test/better-editions/${testInfo.project.name}`
  );
  expect(cleanup.ok()).toBeTruthy();
});

test("a series' menu starts a Better Edition Search, and its find is listed with the Owned Copy it improves on and downloads through the review", async ({
  page,
}, testInfo) => {
  test.setTimeout(60_000);
  const project = testInfo.project.name;
  await signIn(page);
  const fixture = await setUp(page, project);
  await mockShelf(page, fixture);
  const panel = page.getByRole("tabpanel");

  // Before any search, the tab says where a search starts.
  await page.goto("/downloader?tab=better-editions");
  await expect(
    page.getByRole("tab", { name: "Better editions", exact: true })
  ).toHaveAttribute("aria-selected", "true");
  await expect(
    panel.getByText("No libraries ticked", { exact: true })
  ).toBeVisible();

  // The series' ⋮ menu queues the Task and links to the tab.
  await page.goto(`/libraries/${fixture.libraryId}`);
  await findBetterEditions(page, fixture);
  const queued = page
    .getByRole("status")
    .filter({ hasText: "Better Edition Search queued" });
  await expect(queued).toContainText(
    "Its finds are listed in Discover, under Better editions."
  );
  const active = (
    (await (await page.request.get("/api/jobs")).json()) as {
      id: number;
      type: string;
      status: string;
      payload: { seriesId?: number };
    }[]
  ).find((job) => job.type === "find-better-editions");
  expect(active?.payload.seriesId).toBe(fixture.series.id);

  // A second search is refused while that one runs, with the reason.
  await findBetterEditions(page, fixture);
  await expect(
    page.getByText(
      "A Better Edition Search is already queued or running. Wait for it to finish, or cancel it, before starting another.",
      { exact: true }
    )
  ).toBeVisible();

  await queued.getByRole("button", { name: "Open Better editions" }).click();
  await expect(page).toHaveURL(/\/downloader\?tab=better-editions$/);
  await expect(
    panel.getByText("A Better Edition Search is running.", { exact: false })
  ).toBeVisible();
  await expect(panel.getByRole("link", { name: "View Task" })).toHaveAttribute(
    "href",
    `/jobs?job=${active!.id}`
  );

  // Once the Task settles the find is listed, without a reload.
  await page.request.post(`/api/__test/better-editions/${project}/release`);
  await expect
    .poll(() => taskStatus(page, active!.id), { timeout: 15_000 })
    .toBe("completed");
  const card = panel
    .getByRole("article")
    .filter({ hasText: fixture.find.title });
  await expect(card).toBeVisible({ timeout: 15_000 });
  // The verdict sits on the cover, or beside the source at phone width.
  await expect(
    card.getByText("Better edition", { exact: true }).filter({ visible: true })
  ).toHaveCount(1);
  await expect(
    card.getByText(`Improves on ${fixture.series.ownedTitle}`, { exact: true })
  ).toBeVisible();
  // The list fits a phone: nothing scrolls sideways.
  expect(
    await page.evaluate(
      () =>
        document.documentElement.scrollWidth <=
        document.documentElement.clientWidth
    )
  ).toBe(true);

  // The existing preview opens from the card.
  await card
    .getByRole("button", { name: `View details for ${fixture.find.title}` })
    .click();
  const details = page.getByRole("dialog");
  await expect(details.getByText(fixture.find.title).first()).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(details).toBeHidden();

  // Download, from the keyboard, opens the Download better edition review.
  const sent: { source: string; galleryId: string; url?: string }[] = [];
  await page.route("**/api/downloads", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    sent.push(route.request().postDataJSON());
    await route.fulfill({ status: 201, json: { id: 4100, status: "queued" } });
  });
  const download = card.getByRole("button", {
    name: `Download ${fixture.find.title}`,
  });
  await download.focus();
  await page.keyboard.press("Enter");
  const review = page.getByRole("dialog");
  await expect(
    review.getByRole("heading", { name: "Better edition available" })
  ).toBeVisible();
  await expect(
    review.getByText(fixture.series.ownedTitle, { exact: true })
  ).toBeVisible();
  await review
    .getByRole("button", { name: "Download better edition", exact: true })
    .click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({
    source: fixture.find.source,
    galleryId: fixture.find.galleryId,
    url: fixture.find.url,
    allowDuplicate: true,
  });
});

test("after a search that found nothing, the tab says nothing is waiting", async ({
  page,
}, testInfo) => {
  const project = testInfo.project.name;
  await signIn(page);
  const fixture = await setUp(page, project);
  const started = await page.request.post(
    "/api/doujin/better-editions/search",
    { data: { seriesId: fixture.quietSeries.id } }
  );
  expect(started.status()).toBe(202);
  const { id } = await started.json();
  await expect
    .poll(() => taskStatus(page, id), { timeout: 15_000 })
    .toBe("completed");

  await page.goto("/downloader?tab=better-editions");

  const panel = page.getByRole("tabpanel");
  await expect(
    panel.getByText("No better editions waiting", { exact: true })
  ).toBeVisible();
  await expect(panel.getByText("No search yet")).toHaveCount(0);
});

test("a find is dismissed from its card, stays under Dismissed when found again, and is restored to the waiting list", async ({
  page,
}, testInfo) => {
  test.setTimeout(60_000);
  const project = testInfo.project.name;
  await signIn(page);
  const fixture = await setUp(page, project);
  /** Run the fixture series' search to its end. */
  const search = async () => {
    const started = await page.request.post(
      "/api/doujin/better-editions/search",
      { data: { seriesId: fixture.series.id } }
    );
    expect(started.status()).toBe(202);
    const { id } = await started.json();
    await page.request.post(`/api/__test/better-editions/${project}/release`);
    await expect
      .poll(() => taskStatus(page, id), { timeout: 15_000 })
      .toBe("completed");
  };
  await search();

  await page.goto("/downloader?tab=better-editions");
  const panel = page.getByRole("tabpanel");
  const card = panel
    .getByRole("article")
    .filter({ hasText: fixture.find.title });
  const filter = panel.getByRole("radiogroup", { name: "Finds shown" });
  const waiting = filter.getByRole("radio", { name: "Waiting", exact: true });
  const dismissedFilter = filter.getByRole("radio", {
    name: "Dismissed",
    exact: true,
  });
  const dismiss = card.getByRole("button", {
    name: `Dismiss ${fixture.find.title}`,
  });
  await expect(waiting).toBeChecked();
  await expect(card).toBeVisible();
  // A waiting find offers Dismiss next to Download.
  await expect(
    card.getByRole("button", { name: `Download ${fixture.find.title}` })
  ).toBeVisible();

  // Dismiss, from the keyboard: the find leaves the waiting list.
  await dismiss.focus();
  await page.keyboard.press("Enter");
  await expect(card).toHaveCount(0);
  await expect(
    panel.getByText("No better editions waiting", { exact: true })
  ).toBeVisible();
  // Focus is not dropped with the card: it moves to the filter.
  await expect(waiting).toBeFocused();

  // A dismissal can be taken back where it was made.
  const notice = page
    .getByRole("status")
    .filter({ hasText: "moved to Dismissed" });
  await expect(notice).toContainText(fixture.find.title);
  await notice.getByRole("button", { name: "Undo" }).click();
  await expect(card).toBeVisible();
  await dismiss.click();
  await expect(card).toHaveCount(0);

  // The Dismissed filter lists it, with the Owned Copy it improves on.
  await dismissedFilter.click();
  await expect(dismissedFilter).toBeChecked();
  await expect(card).toBeVisible();
  await expect(
    card.getByText(`Improves on ${fixture.series.ownedTitle}`, { exact: true })
  ).toBeVisible();
  await expect(dismiss).toHaveCount(0);
  const restore = card.getByRole("button", {
    name: `Restore ${fixture.find.title}`,
  });
  await expect(restore).toBeVisible();

  // A later search finds the gallery again and leaves it dismissed.
  await search();
  await page.reload();
  await expect(waiting).toBeChecked();
  await expect(
    panel.getByText("No better editions waiting", { exact: true })
  ).toBeVisible();
  await expect(card).toHaveCount(0);
  await dismissedFilter.click();
  await expect(card).toBeVisible();

  // Restore returns it to the waiting list.
  await restore.click();
  await expect(card).toHaveCount(0);
  await expect(
    panel.getByText("No dismissed finds", { exact: true })
  ).toBeVisible();
  await waiting.click();
  await expect(card).toBeVisible();
  await expect(dismiss).toBeVisible();
});

test("Find better editions is disabled until a library is ticked, then starts one search for the ticked libraries", async ({
  page,
}, testInfo) => {
  test.setTimeout(60_000);
  const project = testInfo.project.name;
  await signIn(page);
  const fixture = await setUp(page, project);
  const panel = page.getByRole("tabpanel");
  const picker = panel.getByRole("group", {
    name: "Libraries to search for better editions",
  });
  const library = picker.getByRole("button", { name: "E2E Doujinshi" });
  const find = panel.getByRole("button", {
    name: "Find better editions",
    exact: true,
  });
  const again = panel.getByRole("button", {
    name: "Search everything again",
    exact: true,
  });
  const searches = async () =>
    (
      (await (await page.request.get("/api/jobs")).json()) as {
        id: number;
        type: string;
        status: string;
        payload: { libraryIds?: number[]; searchEverythingAgain?: boolean };
      }[]
    ).filter((job) => job.type === "find-better-editions");

  // Nothing is ticked at first: the button is disabled and says why.
  await page.goto("/downloader?tab=better-editions");
  await expect(library).toHaveAttribute("aria-pressed", "false");
  await expect(find).toBeDisabled();
  await expect(again).toBeDisabled();
  await expect(find).toHaveAccessibleDescription(
    /Tick at least one library to search\./
  );
  await expect(
    panel.getByText("Tick at least one library to search.", { exact: true })
  ).toBeVisible();
  await expect(
    panel.getByText("No libraries ticked", { exact: true })
  ).toBeVisible();

  // Ticking a library, from the keyboard, enables it.
  await library.focus();
  await page.keyboard.press("Enter");
  await expect(library).toHaveAttribute("aria-pressed", "true");
  await expect(find).toBeEnabled();
  await expect(panel.getByText("No search yet", { exact: true })).toBeVisible();

  // The ticked library is remembered.
  await page.reload();
  await expect(library).toHaveAttribute("aria-pressed", "true");
  await expect(find).toBeEnabled();

  // One Task starts for the ticked libraries.
  await find.click();
  await expect(
    panel.getByText("A Better Edition Search is running.", { exact: false })
  ).toBeVisible();
  const [started, ...others] = await searches();
  expect(others).toEqual([]);
  expect(started.payload).toEqual({ libraryIds: [fixture.libraryId] });

  // While it is queued or running, both buttons are disabled and say why.
  await expect(find).toBeDisabled();
  await expect(again).toBeDisabled();
  await expect(find).toHaveAccessibleDescription(
    /A Better Edition Search is already queued or running\./
  );
  // The controls fit a phone: nothing scrolls sideways.
  expect(
    await page.evaluate(
      () =>
        document.documentElement.scrollWidth <=
        document.documentElement.clientWidth
    )
  ).toBe(true);

  // Once the Task settles its find is listed and a search can start again.
  await page.request.post(`/api/__test/better-editions/${project}/release`);
  await expect
    .poll(() => taskStatus(page, started.id), { timeout: 15_000 })
    .toBe("completed");
  await expect(
    panel.getByRole("article").filter({ hasText: fixture.find.title })
  ).toBeVisible({ timeout: 15_000 });
  await expect(find).toBeEnabled();

  // Search everything again starts a search that ignores what was searched.
  await again.click();
  await expect
    .poll(async () => (await searches()).length, { timeout: 15_000 })
    .toBe(2);
  const repeated = (await searches()).find((job) => job.id !== started.id);
  expect(repeated?.payload).toEqual({
    libraryIds: [fixture.libraryId],
    searchEverythingAgain: true,
  });
  await expect
    .poll(() => taskStatus(page, repeated!.id), { timeout: 15_000 })
    .toBe("completed");
});

test("while Kavita is unreachable the button says why, and stored finds are still listed and download", async ({
  page,
}, testInfo) => {
  test.setTimeout(60_000);
  const project = testInfo.project.name;
  await signIn(page);
  const fixture = await setUp(page, project);
  // A find from an earlier search.
  const earlier = await page.request.post(
    "/api/doujin/better-editions/search",
    { data: { seriesId: fixture.series.id } }
  );
  expect(earlier.status()).toBe(202);
  await page.request.post(`/api/__test/better-editions/${project}/release`);
  await expect
    .poll(async () => taskStatus(page, (await earlier.json()).id), {
      timeout: 15_000,
    })
    .toBe("completed");
  // Kavita stops answering.
  await page.route("**/api/recommendations/libraries", (route) =>
    route.fulfill({
      status: 502,
      json: { error: "Kavita did not answer at http://kavita.example" },
    })
  );

  await page.goto("/downloader?tab=better-editions");

  const panel = page.getByRole("tabpanel");
  const find = panel.getByRole("button", {
    name: "Find better editions",
    exact: true,
  });
  await expect(find).toBeDisabled();
  await expect(find).toHaveAccessibleDescription(
    /Kavita is unreachable, so a search cannot start\./
  );
  await expect(
    panel.getByText("Kavita is unreachable, so a search cannot start.", {
      exact: false,
    })
  ).toBeVisible();
  const card = panel
    .getByRole("article")
    .filter({ hasText: fixture.find.title });
  await expect(card).toBeVisible();
  await expect(
    card.getByText(`Improves on ${fixture.series.ownedTitle}`, { exact: true })
  ).toBeVisible();
  await card
    .getByRole("button", { name: `Download ${fixture.find.title}` })
    .click();
  await expect(
    page
      .getByRole("dialog")
      .getByRole("heading", { name: "Better edition available" })
  ).toBeVisible();
});
